import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { FocasCallInFlight } from '../../machines/fanuc/focasThread.js';

/** The FOCAS port of a FANUC control. The heartbeat counts the TCP connections to it. */
const FOCAS_PORT = 8193;
/** The resolution of the event loop delay. A finer one costs more CPU. */
const LOOP_RESOLUTION_MS = 20;
const NS_PER_MS = 1e6;

/** The names of the states in /proc/net/tcp (include/net/tcp_states.h) */
const TCP_STATES: Record<string, string> = {
  '01': 'ESTABLISHED', '02': 'SYN_SENT', '03': 'SYN_RECV', '04': 'FIN_WAIT1', '05': 'FIN_WAIT2', '06': 'TIME_WAIT',
  '07': 'CLOSE', '08': 'CLOSE_WAIT', '09': 'LAST_ACK', '0A': 'LISTEN', '0B': 'CLOSING',
};

/** avg10 of the "some" and "full" lines of a /proc/pressure file: the percent of time that tasks waited in the last 10 seconds */
export interface Pressure {
  some?: number;
  full?: number;
}

/**
 * The values of one heartbeat line. Each value is optional: a file that is missing (a Mac, Windows, an older kernel)
 * leaves its value out. The short names keep each line small: the detailed heartbeat writes a line each 2 seconds.
 */
export interface HealthReadings {
  /** Seconds since Chatter started */
  up: number;
  /** Seconds since the computer started (/proc/uptime) */
  sysUp?: number;
  /** The memory of the Chatter process in KB */
  rssKb: number;
  heapKb: number;
  externalKb: number;
  arrayBuffersKb: number;
  /** The longest event loop delay, and its 99th percentile, since the last line */
  loopMaxMs: number;
  loopP99Ms: number;
  /** The threads and the open files of the Chatter process */
  threads?: number;
  fds?: number;
  /** /proc/meminfo, in KB */
  memAvailableKb?: number;
  memFreeKb?: number;
  swapFreeKb?: number;
  dirtyKb?: number;
  /** /proc/loadavg: the 1, 5 and 15 minute load */
  load?: number[];
  psi?: { cpu?: Pressure; memory?: Pressure; io?: Pressure };
  cpuTempC?: number;
  /** The under-voltage alarm of a Raspberry Pi (hwmon rpi_volt) */
  underVoltage?: boolean;
  /** The TCP connections to the FOCAS port, by state */
  focasTcp?: Record<string, number>;
  /** The native FOCAS call that runs now on each FANUC machine */
  focas: FocasCallInFlight[];
}

export interface HealthSources {
  /** "/" of the computer. Tests give a folder with a fake /proc and /sys. */
  root?: string;
  memoryUsage?: () => NodeJS.MemoryUsage;
  uptime?: () => number;
  focasCalls?: () => FocasCallInFlight[];
  /** Tests give a spy, to see when the measurement starts */
  monitorLoopDelay?: typeof monitorEventLoopDelay;
}

/**
 * Reads the health of Chatter and of the computer for the heartbeat (see FlightRecorder).
 * It reads /proc and /sys directly and starts no process, so it is cheap enough for a Pi with 512 MB.
 * Each read is async, so a slow file never holds up the polls of the machines.
 */
export class HealthReader {
  private readonly root: string;
  private readonly memoryUsage: () => NodeJS.MemoryUsage;
  private readonly uptime: () => number;
  private readonly focasCalls: () => FocasCallInFlight[];
  private readonly monitorLoopDelay: typeof monitorEventLoopDelay;
  /** Null until start(), so a heartbeat that is off starts no timer */
  private loopDelay: IntervalHistogram | null = null;
  /** The under-voltage alarm file: undefined before the first search, null when the computer has none */
  private voltageAlarm: string | null | undefined;

  constructor({
    root = '/', memoryUsage = () => process.memoryUsage(), uptime = () => process.uptime(), focasCalls = () => [],
    monitorLoopDelay = monitorEventLoopDelay,
  }: HealthSources = {}) {
    this.root = root;
    this.memoryUsage = memoryUsage;
    this.uptime = uptime;
    this.focasCalls = focasCalls;
    this.monitorLoopDelay = monitorLoopDelay;
  }

  /** Start the event loop measurement */
  start(): void {
    if (this.loopDelay) return;
    this.loopDelay = this.monitorLoopDelay({ resolution: LOOP_RESOLUTION_MS });
    this.loopDelay.enable();
  }

  /** Stop the event loop measurement */
  stop(): void {
    this.loopDelay?.disable();
  }

  async read(): Promise<HealthReadings> {
    const [uptime, status, fds, meminfo, loadavg, cpu, memory, io, temperature, underVoltage, tcp, tcp6] = await Promise.all([
      this.text('proc/uptime'), this.text('proc/self/status'), this.count('proc/self/fd'), this.text('proc/meminfo'),
      this.text('proc/loadavg'), this.text('proc/pressure/cpu'), this.text('proc/pressure/memory'), this.text('proc/pressure/io'),
      this.text('sys/class/thermal/thermal_zone0/temp'), this.underVoltage(), this.text('proc/net/tcp'), this.text('proc/net/tcp6'),
    ]);
    const usage = this.memoryUsage();
    const psi = definedOnly({ cpu: readPressure(cpu), memory: readPressure(memory), io: readPressure(io) });
    const load = loadavg?.trim().split(/\s+/).slice(0, 3).map(Number);
    const tcpTexts = [tcp, tcp6].filter(text => text !== null);
    return definedOnly({
      up: round(this.uptime(), 1),
      sysUp: numberOrUndefined(uptime?.split(/\s+/)[0], value => round(value, 1)),
      rssKb: kb(usage.rss),
      heapKb: kb(usage.heapUsed),
      externalKb: kb(usage.external),
      arrayBuffersKb: kb(usage.arrayBuffers),
      ...this.takeLoopDelay(),
      threads: numberOrUndefined(field(status, 'Threads')),
      fds,
      memAvailableKb: numberOrUndefined(field(meminfo, 'MemAvailable')),
      memFreeKb: numberOrUndefined(field(meminfo, 'MemFree')),
      swapFreeKb: numberOrUndefined(field(meminfo, 'SwapFree')),
      dirtyKb: numberOrUndefined(field(meminfo, 'Dirty')),
      load: load?.length === 3 && load.every(Number.isFinite) ? load : undefined,
      psi: Object.keys(psi).length > 0 ? psi : undefined,
      cpuTempC: numberOrUndefined(temperature?.trim(), value => round(value / 1000, 1)),
      underVoltage,
      focasTcp: tcpTexts.length > 0 ? countTcpStates(tcpTexts, FOCAS_PORT) : undefined,
      focas: this.focasCalls(),
    }) as HealthReadings;
  }

  /** The event loop delay since the last line. Then the count starts again. */
  private takeLoopDelay(): { loopMaxMs: number; loopP99Ms: number } {
    const delay = this.loopDelay;
    if (!delay) return { loopMaxMs: 0, loopP99Ms: 0 };
    // Each sample is the time between two ticks of the timer, so the resolution is taken off
    const delayMs = (ns: number) => round(Math.max(0, ns / NS_PER_MS - LOOP_RESOLUTION_MS), 1);
    const values = delay.count > 0 ? { loopMaxMs: delayMs(delay.max), loopP99Ms: delayMs(delay.percentile(99)) } : { loopMaxMs: 0, loopP99Ms: 0 };
    delay.reset();
    return values;
  }

  /** The under-voltage alarm of a Raspberry Pi, or undefined on a computer with no such sensor */
  private async underVoltage(): Promise<boolean | undefined> {
    if (this.voltageAlarm === undefined) this.voltageAlarm = await this.findVoltageAlarm();
    if (this.voltageAlarm === null) return undefined;
    const alarm = await readText(this.voltageAlarm);
    return alarm === null ? undefined : alarm.trim() === '1';
  }

  /** The hwmon folder whose name is rpi_volt. The number of the folder can change at each start. */
  private async findVoltageAlarm(): Promise<string | null> {
    const folder = path.join(this.root, 'sys/class/hwmon');
    const names = await readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      if ((await readText(path.join(folder, name, 'name')))?.trim() === 'rpi_volt') return path.join(folder, name, 'in0_lcrit_alarm');
    }
    return null;
  }

  private text(file: string): Promise<string | null> {
    return readText(path.join(this.root, file));
  }

  private count(folder: string): Promise<number | undefined> {
    return readdir(path.join(this.root, folder)).then(names => names.length, () => undefined);
  }
}

/** avg10 of the some and full lines, or undefined when the file is missing (an older kernel, or no PSI) */
export function readPressure(text: string | null): Pressure | undefined {
  const pressure: Pressure = {};
  for (const line of text?.split('\n') ?? []) {
    const match = /^(some|full) avg10=([\d.]+)/.exec(line);
    if (match) pressure[match[1] as keyof Pressure] = Number(match[2]);
  }
  return Object.keys(pressure).length > 0 ? pressure : undefined;
}

/** The connections to `port` in the texts of /proc/net/tcp and /proc/net/tcp6, by state */
export function countTcpStates(texts: string[], port: number): Record<string, number> {
  const counts: Record<string, number> = {};
  const portHex = port.toString(16).toUpperCase().padStart(4, '0');
  for (const text of texts) {
    for (const line of text.split('\n').slice(1)) {
      const [, , remote, state] = line.trim().split(/\s+/);
      if (!remote?.endsWith(`:${portHex}`) || state === undefined) continue;
      const name = TCP_STATES[state] ?? state;
      counts[name] = (counts[name] ?? 0) + 1;
    }
  }
  return counts;
}

async function readText(file: string): Promise<string | null> {
  return readFile(file, 'utf8').catch(() => null);
}

/** The number of a line such as "MemAvailable:   45678 kB" or "Threads:\t17" */
function field(text: string | null, name: string): string | undefined {
  return text?.match(new RegExp(`^${name}:\\s*(\\d+)`, 'm'))?.[1];
}

function numberOrUndefined(text: string | undefined, change: (value: number) => number = value => value): number | undefined {
  if (text === undefined || text === '') return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? change(value) : undefined;
}

function kb(bytes: number): number {
  return Math.round(bytes / 1024);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** A copy with no undefined value, so JSON.stringify writes no empty field */
function definedOnly<Value extends object>(value: Value): Partial<Value> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<Value>;
}
