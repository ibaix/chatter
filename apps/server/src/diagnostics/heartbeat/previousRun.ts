import type { LogContext } from '../../logging/logger.js';
import type { FocasCallInFlight } from '../../machines/fanuc/focasThread.js';

/** The part of a boot ID that each heartbeat line has, so a line tells which start of the computer it is from */
export const BOOT_PREFIX_LENGTH = 8;

/** One line of the heartbeat file, as far as the summary reads it */
interface HeartbeatLine {
  t: string;
  kind?: string;
  boot?: string;
  sysUp?: number;
  memAvailableKb?: number;
  underVoltage?: boolean;
  load?: number[];
  cpuTempC?: number;
  rssKb?: number;
  loopMaxMs?: number;
  focas?: FocasCallInFlight[];
}

export interface PreviousRunSummary {
  level: 'info' | 'warn';
  message: string;
  context: LogContext;
}

/**
 * The first line that the owner reads after the computer or Chatter stopped: how the last run ended.
 * `tail` is the end of the heartbeat file from before this start. A power cut can leave the last line as zero bytes,
 * or cut it, so the summary uses the last line that is whole JSON.
 * When the boot ID of the last line is not the boot ID now, the whole computer restarted (a power cut, a crash of the
 * computer, or a reboot). Else only Chatter restarted.
 * The file can be from an older or newer version of Chatter, or be damaged, so each value of the wrong type is left out.
 */
export function summarizePreviousRun(
  tail: string, bootId: string | null, now: number, computerUptimeSeconds?: number,
): PreviousRunSummary | null {
  const lines = tail.split('\n').map(parseLine).filter(line => line !== null);
  const last = lines.at(-1);
  if (!last) return null;

  const boot = bootId?.slice(0, BOOT_PREFIX_LENGTH);
  const restarted = boot !== undefined && last.boot !== undefined ? { computerRestarted: boot !== last.boot } : {};
  if (last.kind === 'stop') {
    return { level: 'info', message: 'The last run of Chatter stopped normally', context: { ...restarted, lastLineAt: last.t } };
  }

  // A heartbeat from before the last start belongs to an earlier run
  const lastStart = lines.map(line => line.kind).lastIndexOf('start');
  const beat = lines.slice(lastStart + 1).filter(line => line.kind === 'beat').at(-1);
  const computerStartedAt = restarted.computerRestarted && computerUptimeSeconds !== undefined
    ? new Date(now - computerUptimeSeconds * 1000).toISOString()
    : undefined;
  return {
    level: 'warn',
    message: messageOf(restarted.computerRestarted),
    context: definedOnly({ ...restarted, lastLineAt: last.t, lastHeartbeatAt: beat?.t, computerStartedAt, ...(beat && lastValues(beat)) }),
  };
}

/** The values of the last heartbeat that tell most about a stop: the memory, the voltage, the load, and the FOCAS calls */
function lastValues(beat: HeartbeatLine): LogContext {
  return {
    memAvailableKb: beat.memAvailableKb,
    underVoltage: beat.underVoltage,
    load: beat.load?.join(' '),
    cpuTempC: beat.cpuTempC,
    rssKb: beat.rssKb,
    loopMaxMs: beat.loopMaxMs,
    computerUptimeSeconds: beat.sysUp,
    focasInFlight: beat.focas && describeCalls(beat.focas),
  };
}

function messageOf(computerRestarted: boolean | undefined): string {
  if (computerRestarted === undefined) return 'Chatter did not stop normally after the last heartbeat';
  return computerRestarted
    ? 'The computer restarted after the last heartbeat, and Chatter did not stop normally'
    : 'Chatter restarted after the last heartbeat with no normal stop, but the computer did not restart';
}

/** "fanuc_1 connect 192.168.0.101 (9.0 s)", or "none" */
function describeCalls(calls: FocasCallInFlight[]): string {
  if (calls.length === 0) return 'none';
  return calls.map(({ machine, call, host, ms }) => [machine, call, host, `(${(ms / 1000).toFixed(1)} s)`].filter(Boolean).join(' ')).join('; ');
}

function parseLine(text: string): HeartbeatLine | null {
  if (!text.startsWith('{')) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.t !== 'string') return null;
  return {
    t: value.t,
    kind: stringOf(value.kind),
    boot: stringOf(value.boot),
    sysUp: numberOf(value.sysUp),
    memAvailableKb: numberOf(value.memAvailableKb),
    underVoltage: typeof value.underVoltage === 'boolean' ? value.underVoltage : undefined,
    load: Array.isArray(value.load) && value.load.length === 3 && value.load.every(item => numberOf(item) !== undefined)
      ? value.load as number[]
      : undefined,
    cpuTempC: numberOf(value.cpuTempC),
    rssKb: numberOf(value.rssKb),
    loopMaxMs: numberOf(value.loopMaxMs),
    focas: Array.isArray(value.focas) ? value.focas.filter(isCall) : undefined,
  };
}

function isCall(value: unknown): value is FocasCallInFlight {
  return isRecord(value) && typeof value.machine === 'string' && typeof value.call === 'string' && numberOf(value.ms) !== undefined
    && (value.host === undefined || typeof value.host === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function definedOnly(value: LogContext): LogContext {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
