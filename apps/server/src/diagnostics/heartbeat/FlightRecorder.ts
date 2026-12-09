import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../../logging/logger.js';
import type { FocasCallEvent, FocasCallInFlight } from '../../machines/fanuc/focasThread.js';
import type { SettingsTable } from '../../storage/settingsTable.js';
import { HeartbeatFile } from './HeartbeatFile.js';
import { HealthReader, type HealthReadings } from './healthReadings.js';
import { BOOT_PREFIX_LENGTH, summarizePreviousRun } from './previousRun.js';

const log = createLogger('heartbeat');

/** The time between two heartbeat lines: normal, and in the detailed mode */
const NORMAL_INTERVAL_MS = 30_000;
const DETAILED_INTERVAL_MS = 2_000;
/** At the start, the summary reads this much of the end of the heartbeat file from before */
const PREVIOUS_RUN_BYTES = 64 * 1024;
/** The longest time that a stop waits for a heartbeat that runs, so a stuck read of /proc cannot hold up the shutdown */
const STOP_WAIT_MS = 1_000;
/** Linux gives a new random ID at each start of the computer */
const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';

/** The detailed mode writes more to the card, so it ends after this time, also when the Admin forgets it */
const DETAILED_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

/** The saved switch: 'off', or the end time of the detailed mode (ISO). Versions before the end time saved 'on'. */
const SETTING_KEY = 'heartbeat_detailed';
const SETTING_OLD_ON = 'on';
const SETTING_OFF = 'off';

/** What Settings > Diagnostics shows about the heartbeat */
export interface HeartbeatState {
  /** False when HEARTBEAT=off. Then Chatter writes no heartbeat. */
  on: boolean;
  /** A line each 2 seconds, not each 30 seconds, and a line for each FOCAS connect and disconnect */
  detailed: boolean;
  /** When the detailed mode goes back to the normal mode (ISO), or null. HEARTBEAT=detailed has no end time. */
  detailedUntil: string | null;
  /** HEARTBEAT=detailed is set. Then the switch in the web app cannot turn the detailed mode off. */
  detailedByEnvironment: boolean;
  intervalSeconds: number;
}

/** Where the detailed switch is saved */
export interface HeartbeatSettingStore {
  read(): string | undefined;
  write(value: string): void;
}

export function sqliteHeartbeatSettingStore(settings: SettingsTable): HeartbeatSettingStore {
  return { read: () => settings.get(SETTING_KEY), write: value => settings.set({ [SETTING_KEY]: value }) };
}

/** The switch, kept only until Chatter stops. For tests, and for an app with no database. */
export function memoryHeartbeatSettingStore(): HeartbeatSettingStore {
  let saved: string | undefined;
  return { read: () => saved, write: value => void (saved = value) };
}

/** The parts of a HeartbeatFile that the recorder uses, so tests can give a file in memory */
export type HeartbeatSink = Pick<HeartbeatFile, 'append' | 'tail' | 'close' | 'filePaths'>;

export interface FlightRecorderParts {
  /** Null: the heartbeat is off */
  file: HeartbeatSink | null;
  /** start() begins the measurements that run between two lines. It is called only when the heartbeat is on. */
  health: { read(): Promise<HealthReadings>; start?(): void; stop(): void };
  version: string;
  readBootId?: () => Promise<string | null>;
  store: HeartbeatSettingStore;
  /** HEARTBEAT=off turns the heartbeat off. HEARTBEAT=detailed turns on the detailed mode. */
  environment?: NodeJS.ProcessEnv;
  /** The FOCAS threads, for a line at each connect and disconnect in the detailed mode */
  focas?: { watchCalls(watcher: (event: FocasCallEvent) => void): () => void };
}

/**
 * The heartbeat ("flight recorder"): one line of health values each 30 seconds (each 2 seconds in the detailed mode)
 * in `flight/heartbeat.log` in the data volume. Each line goes to the card before the next one, so after a power cut
 * or a crash of the whole computer, the last lines tell what happened just before: the free memory, the under-voltage
 * alarm of a Pi, the load, and the FOCAS call that ran.
 * At each start, it logs how the last run ended (see previousRun.ts), and writes a start line with the boot ID of Linux.
 */
export class FlightRecorder {
  private readonly file: HeartbeatSink | null;
  private readonly health: FlightRecorderParts['health'];
  private readonly detailedByEnvironment: boolean;
  /** The end time of the saved switch (ms), or null when it is off. Read once, so a heartbeat each 2 seconds does not ask the database. */
  private detailedUntil: number | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> = Promise.resolve();
  private isStarted = false;
  private isStopped = false;
  private boot: string | undefined;
  private unwatch: (() => void) | null = null;

  constructor(private readonly parts: FlightRecorderParts) {
    const mode = parts.environment?.HEARTBEAT?.trim().toLowerCase();
    this.file = mode === 'off' ? null : parts.file;
    this.health = parts.health;
    this.detailedByEnvironment = mode === 'detailed';
    this.detailedUntil = this.readDetailedUntil();
  }

  /** The heartbeat in `dataFolder`/flight, with the real /proc and /sys, and the FOCAS calls of `focas` */
  static forDataFolder(
    dataFolder: string,
    { focasCalls, ...parts }: Omit<FlightRecorderParts, 'file' | 'health'> & { focasCalls?: () => FocasCallInFlight[] },
  ): FlightRecorder {
    return new FlightRecorder({
      ...parts,
      file: new HeartbeatFile(path.join(dataFolder, 'flight', 'heartbeat.log')),
      health: new HealthReader({ focasCalls }),
    });
  }

  /** A heartbeat that writes nothing, for tests and for an app with no data folder */
  static off(): FlightRecorder {
    return new FlightRecorder({
      file: null,
      health: { read: () => Promise.reject(new Error('The heartbeat is off')), stop: () => undefined },
      version: '',
      store: memoryHeartbeatSettingStore(),
    });
  }

  get state(): HeartbeatState {
    const until = this.detailedByEnvironment ? null : this.savedDetailedUntil();
    const detailed = this.detailedByEnvironment || until !== null;
    return {
      on: this.file !== null,
      detailed,
      detailedUntil: until === null ? null : new Date(until).toISOString(),
      detailedByEnvironment: this.detailedByEnvironment,
      intervalSeconds: (detailed ? DETAILED_INTERVAL_MS : NORMAL_INTERVAL_MS) / 1000,
    };
  }

  /** The heartbeat files, the old file first. None when the heartbeat is off. */
  get filePaths(): string[] {
    return this.file?.filePaths ?? [];
  }

  /** Log how the last run ended, write the start line and the first heartbeat, then a heartbeat at each interval */
  async start(): Promise<void> {
    const file = this.file;
    if (!file || this.isStarted) return;
    this.isStarted = true;
    this.health.start?.();
    const readBootId = this.parts.readBootId ?? readLinuxBootId;
    // The heartbeat must never stop Chatter from starting
    const [tail, bootId] = await Promise.all([file.tail(PREVIOUS_RUN_BYTES).catch(() => ''), readBootId().catch(() => null)]);
    this.boot = bootId?.slice(0, BOOT_PREFIX_LENGTH);
    const readings = await this.readHealth();
    logPreviousRun(tail, bootId, readings?.sysUp);

    void file.append(this.lineOf('start', { ...(bootId && { bootId }), version: this.parts.version, intervalSeconds: this.state.intervalSeconds }));
    if (readings) void file.append(this.lineOf('beat', readings));
    this.unwatch = this.parts.focas?.watchCalls(event => this.writeCall(event)) ?? null;
    this.schedule();
  }

  /** The switch in Settings > Diagnostics. It is saved, so it stays after a restart, until an Admin turns it off or 7 days pass. */
  setDetailed(on: boolean, username: string): HeartbeatState {
    this.detailedUntil = on ? Date.now() + DETAILED_DURATION_MS : null;
    this.saveDetailedUntil();
    log.info(on ? 'Detailed heartbeat on' : 'Detailed heartbeat off', { user: username });
    if (this.timer) {
      clearTimeout(this.timer);
      this.schedule();
    }
    return this.state;
  }

  /** Write a stop line, so the next start knows that this run ended normally */
  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.isStopped = true;
    this.unwatch?.();
    this.health.stop();
    const file = this.file;
    if (!file || !this.isStarted) return;
    await waitAtMost(this.running, STOP_WAIT_MS);
    void file.append(this.lineOf('stop', {}), { keep: true });
    await file.close();
  }

  /** The saved switch. An old 'on' gets an end time 7 days from now. */
  private readDetailedUntil(): number | null {
    const saved = this.parts.store.read();
    if (saved === SETTING_OLD_ON) {
      this.detailedUntil = Date.now() + DETAILED_DURATION_MS;
      this.saveDetailedUntil();
      return this.detailedUntil;
    }
    const until = saved === undefined ? Number.NaN : Date.parse(saved);
    return Number.isNaN(until) ? null : until;
  }

  /** The end time of the saved switch, or null. After the end time, the switch is turned off and saved. */
  private savedDetailedUntil(): number | null {
    if (this.detailedUntil !== null && Date.now() >= this.detailedUntil) {
      this.detailedUntil = null;
      this.saveDetailedUntil();
      log.info('The detailed heartbeat ended after 7 days');
    }
    return this.detailedUntil;
  }

  private saveDetailedUntil(): void {
    try {
      this.parts.store.write(this.detailedUntil === null ? SETTING_OFF : new Date(this.detailedUntil).toISOString());
    } catch (error) {
      log.warn('Could not save the detailed heartbeat switch', { error });
    }
  }

  private schedule(): void {
    if (this.isStopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.beat();
    }, this.state.intervalSeconds * 1000);
    // The timer must not keep the server running at a stop
    this.timer.unref?.();
  }

  private async beat(): Promise<void> {
    const readings = await this.readHealth();
    if (this.isStopped) return;
    if (readings) void this.file?.append(this.lineOf('beat', readings));
    this.schedule();
  }

  private async readHealth(): Promise<HealthReadings | null> {
    try {
      return await this.health.read();
    } catch (error) {
      log.warn('Could not read the health for the heartbeat', { error });
      return null;
    }
  }

  /** A line for each start and end of a FOCAS connect or disconnect, in the detailed mode only */
  private writeCall(event: FocasCallEvent): void {
    if (!this.state.detailed || this.isStopped) return;
    void this.file?.append(this.lineOf('focas', event));
  }

  private lineOf(kind: string, values: object): string {
    return JSON.stringify({ t: new Date().toISOString(), kind, ...(this.boot && { boot: this.boot }), ...values });
  }
}

/** Wait for `promise`, but not longer than `ms` */
async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Log how the last run ended. A damaged file must never stop the start of Chatter. */
function logPreviousRun(tail: string, bootId: string | null, computerUptimeSeconds: number | undefined): void {
  try {
    const summary = summarizePreviousRun(tail, bootId, Date.now(), computerUptimeSeconds);
    if (summary) log[summary.level](summary.message, summary.context);
  } catch (error) {
    log.warn('Could not tell how the last run of Chatter ended', { error });
  }
}

async function readLinuxBootId(): Promise<string | null> {
  const text = await readFile(BOOT_ID_FILE, 'utf8').catch(() => null);
  return text?.trim() || null;
}
