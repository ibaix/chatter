import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureLog, type CapturedLog } from '../../logging/testSupport.js';
import type { FocasCallEvent } from '../../machines/fanuc/focasThread.js';
import { SettingsTable } from '../../storage/settingsTable.js';
import {
  FlightRecorder, memoryHeartbeatSettingStore, sqliteHeartbeatSettingStore, type FlightRecorderParts, type HeartbeatSink,
} from './FlightRecorder.js';
import type { HealthReadings } from './healthReadings.js';
import { HeartbeatFile } from './HeartbeatFile.js';

const BOOT_ID = 'abcdef01-2345-6789-abcd-ef0123456789';

/** A heartbeat file in memory */
class MemoryFile implements HeartbeatSink {
  readonly lines: string[] = [];
  /** The lines that must never be dropped */
  readonly kept: string[] = [];
  closed = false;
  readonly filePaths = ['/data/flight/heartbeat.log.1', '/data/flight/heartbeat.log'];
  constructor(private readonly before = '') {}

  append(line: string, { keep = false }: { keep?: boolean } = {}): Promise<void> {
    this.lines.push(line);
    if (keep) this.kept.push(line);
    return Promise.resolve();
  }

  tail(): Promise<string> {
    return Promise.resolve(this.before);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }

  parsed(): Record<string, unknown>[] {
    return this.lines.map(line => JSON.parse(line) as Record<string, unknown>);
  }

  kinds(): unknown[] {
    return this.parsed().map(line => line.kind);
  }
}

const READINGS = { up: 1, rssKb: 100, heapKb: 50, externalKb: 1, arrayBuffersKb: 1, loopMaxMs: 0, loopP99Ms: 0, focas: [], sysUp: 120 } as HealthReadings;

describe('FlightRecorder', () => {
  let file: MemoryFile;
  let log: CapturedLog;
  let watcher: ((event: FocasCallEvent) => void) | null;
  const unwatch = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-04T10:00:00.000Z') });
    file = new MemoryFile();
    log = captureLog();
    watcher = null;
    unwatch.mockClear();
  });

  afterEach(() => {
    log.restore();
    vi.useRealTimers();
  });

  function recorder(parts: Partial<FlightRecorderParts> = {}) {
    return new FlightRecorder({
      file,
      health: { read: () => Promise.resolve(READINGS), stop: vi.fn() },
      version: '1.8.4',
      readBootId: () => Promise.resolve(BOOT_ID),
      store: memoryHeartbeatSettingStore(),
      environment: {},
      focas: { watchCalls: next => { watcher = next; return unwatch; } },
      ...parts,
    });
  }

  it('writes a start line with the boot ID and the version, then a heartbeat at once and each 30 seconds', async () => {
    await recorder().start();
    await vi.advanceTimersByTimeAsync(0);

    const [start, beat] = file.parsed();
    expect(start).toEqual({ t: '2026-12-04T10:00:00.000Z', kind: 'start', boot: 'abcdef01', bootId: BOOT_ID, version: '1.8.4', intervalSeconds: 30 });
    expect(beat).toEqual({ t: '2026-12-04T10:00:00.000Z', kind: 'beat', boot: 'abcdef01', ...READINGS });

    await vi.advanceTimersByTimeAsync(29_000);
    expect(file.kinds()).toEqual(['start', 'beat']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(file.kinds()).toEqual(['start', 'beat', 'beat']);
  });

  it('writes each 2 seconds in the detailed mode, and saves the switch with the user in the log', async () => {
    const store = memoryHeartbeatSettingStore();
    const heartbeat = recorder({ store });
    await heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(heartbeat.setDetailed(true, 'admin')).toEqual({
      on: true, detailed: true, detailedUntil: '2026-12-11T10:00:00.000Z', detailedByEnvironment: false, intervalSeconds: 2,
    });
    expect(store.read()).toBe('2026-12-11T10:00:00.000Z');
    expect(log.text('info')).toContain('Detailed heartbeat on user=admin');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(file.kinds().filter(kind => kind === 'beat')).toHaveLength(3);

    heartbeat.setDetailed(false, 'admin');
    expect(store.read()).toBe('off');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(file.kinds().filter(kind => kind === 'beat')).toHaveLength(3);
  });

  it('keeps the detailed mode of the settings after a restart, until its end time', async () => {
    const store = memoryHeartbeatSettingStore();
    store.write('2026-12-05T10:00:00.000Z');
    expect(recorder({ store }).state).toEqual({
      on: true, detailed: true, detailedUntil: '2026-12-05T10:00:00.000Z', detailedByEnvironment: false, intervalSeconds: 2,
    });

    store.write('2026-12-04T09:59:59.000Z');
    expect(recorder({ store }).state).toMatchObject({ detailed: false, detailedUntil: null, intervalSeconds: 30 });
    expect(store.read()).toBe('off');
  });

  it('gives a detailed mode that an older version saved as "on" an end time 7 days from now', () => {
    const store = memoryHeartbeatSettingStore();
    store.write('on');
    expect(recorder({ store }).state).toMatchObject({ detailed: true, detailedUntil: '2026-12-11T10:00:00.000Z' });
    expect(store.read()).toBe('2026-12-11T10:00:00.000Z');
  });

  it('goes back to the normal mode 7 days after an Admin turned on the detailed mode', async () => {
    const store = memoryHeartbeatSettingStore();
    const heartbeat = recorder({ store });
    await heartbeat.start();
    heartbeat.setDetailed(true, 'admin');
    await vi.advanceTimersByTimeAsync(2_000);
    const beats = () => file.kinds().filter(kind => kind === 'beat').length;
    expect(beats()).toBe(2);

    vi.setSystemTime(Date.parse('2026-12-11T10:00:00.000Z'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(beats()).toBe(3);
    expect(heartbeat.state).toMatchObject({ detailed: false, detailedUntil: null, intervalSeconds: 30 });
    expect(store.read()).toBe('off');
    expect(log.text('info')).toContain('The detailed heartbeat ended after 7 days');

    await vi.advanceTimersByTimeAsync(29_000);
    expect(beats()).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(beats()).toBe(4);
  });

  it('is detailed with HEARTBEAT=detailed, with no end time, also when the switch is off', () => {
    const heartbeat = recorder({ environment: { HEARTBEAT: 'detailed' } });
    expect(heartbeat.setDetailed(false, 'admin')).toEqual({
      on: true, detailed: true, detailedUntil: null, detailedByEnvironment: true, intervalSeconds: 2,
    });
    vi.setSystemTime(Date.parse('2027-01-01T00:00:00.000Z'));
    expect(heartbeat.state.detailed).toBe(true);
  });

  it.each([' Detailed ', 'DETAILED'])('reads HEARTBEAT=%j as detailed', value => {
    expect(recorder({ environment: { HEARTBEAT: value } }).state.detailedByEnvironment).toBe(true);
  });

  it.each([' OFF ', 'Off'])('reads HEARTBEAT=%j as off', value => {
    expect(recorder({ environment: { HEARTBEAT: value } }).state.on).toBe(false);
  });

  it('is in the normal mode with an unknown HEARTBEAT value', () => {
    expect(recorder({ environment: { HEARTBEAT: 'verbose' } }).state).toEqual({
      on: true, detailed: false, detailedUntil: null, detailedByEnvironment: false, intervalSeconds: 30,
    });
  });

  it('keeps the detailed mode in the SQLite settings, for the next start of Chatter', () => {
    const db = new Database(':memory:');
    const first = recorder({ store: sqliteHeartbeatSettingStore(new SettingsTable(db)) });
    first.setDetailed(true, 'admin');

    const second = recorder({ store: sqliteHeartbeatSettingStore(new SettingsTable(db)) });
    expect(second.state).toMatchObject({ detailed: true, detailedUntil: '2026-12-11T10:00:00.000Z' });
    second.setDetailed(false, 'admin');
    expect(recorder({ store: sqliteHeartbeatSettingStore(new SettingsTable(db)) }).state.detailed).toBe(false);
    db.close();
  });

  it('starts the health measurement only when the heartbeat is on', async () => {
    const off = { read: () => Promise.resolve(READINGS), start: vi.fn(), stop: vi.fn() };
    await recorder({ environment: { HEARTBEAT: 'off' }, health: off }).start();
    expect(off.start).not.toHaveBeenCalled();

    const on = { read: () => Promise.resolve(READINGS), start: vi.fn(), stop: vi.fn() };
    await recorder({ health: on }).start();
    expect(on.start).toHaveBeenCalledTimes(1);
  });

  it('writes nothing with HEARTBEAT=off', async () => {
    const heartbeat = recorder({ environment: { HEARTBEAT: 'off' } });
    await heartbeat.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await heartbeat.stop();

    expect(file.lines).toEqual([]);
    expect(heartbeat.state.on).toBe(false);
    expect(heartbeat.filePaths).toEqual([]);
  });

  it('writes the FOCAS connects and disconnects only in the detailed mode', async () => {
    const heartbeat = recorder();
    await heartbeat.start();
    watcher?.({ phase: 'start', machine: 'm1', call: 'connect', host: '10.0.0.1' });
    heartbeat.setDetailed(true, 'admin');
    watcher?.({ phase: 'end', machine: 'm1', call: 'connect', host: '10.0.0.1', ms: 10_000, result: 'EW_SOCKET' });

    const focas = file.parsed().filter(line => line.kind === 'focas');
    expect(focas).toEqual([{
      t: '2026-12-04T10:00:00.000Z', kind: 'focas', boot: 'abcdef01', phase: 'end', machine: 'm1', call: 'connect', host: '10.0.0.1',
      ms: 10_000, result: 'EW_SOCKET',
    }]);
  });

  it('logs how the last run ended, before it writes its own start line', async () => {
    const before = JSON.stringify({ t: '2026-12-04T09:58:00.000Z', kind: 'beat', boot: '99999999', memAvailableKb: 9000, focas: [] });
    file = new MemoryFile(`${before}\n`);
    await recorder().start();

    expect(log.text('warn')).toContain('The computer restarted after the last heartbeat');
    expect(log.text('warn')).toContain('memAvailableKb=9000');
    expect(log.text('warn')).toContain('computerStartedAt=2026-12-04T09:58:00.000Z');
  });

  it('writes a stop line and closes the file at a normal stop', async () => {
    const health = { read: () => Promise.resolve(READINGS), stop: vi.fn() };
    const heartbeat = recorder({ health });
    await heartbeat.start();
    await heartbeat.stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(file.kinds()).toEqual(['start', 'beat', 'stop']);
    expect(file.kept).toEqual([file.lines[2]]);
    expect(file.closed).toBe(true);
    expect(health.stop).toHaveBeenCalledTimes(1);
    expect(unwatch).toHaveBeenCalledTimes(1);
  });

  it('writes no heartbeat after the stop line when a read of the health ends after the stop', async () => {
    let finishRead: (readings: HealthReadings) => void = () => undefined;
    const read = vi.fn().mockResolvedValueOnce(READINGS)
      .mockImplementationOnce(() => new Promise<HealthReadings>(resolve => { finishRead = resolve; }));
    const heartbeat = recorder({ health: { read, stop: vi.fn() } });
    await heartbeat.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);

    const stopping = heartbeat.stop();
    finishRead(READINGS);
    await stopping;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(file.kinds()).toEqual(['start', 'beat', 'stop']);
  });

  it('stops within 1 second when a read of the health never ends', async () => {
    const read = vi.fn().mockResolvedValueOnce(READINGS).mockImplementation(() => new Promise(() => undefined));
    const heartbeat = recorder({ health: { read, stop: vi.fn() } });
    await heartbeat.start();
    await vi.advanceTimersByTimeAsync(30_000);

    let stopped = false;
    const stopping = heartbeat.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(file.kinds()).toEqual(['start', 'beat', 'stop']);
    expect(file.closed).toBe(true);
  });

  it('goes on after a read that fails', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('broken /proc')).mockResolvedValue(READINGS);
    await recorder({ health: { read, stop: vi.fn() } }).start();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(file.kinds()).toEqual(['start', 'beat']);
    expect(log.text('warn')).toContain('Could not read the health for the heartbeat');
  });

  it('starts also when the old file or the boot ID cannot be read', async () => {
    file.tail = () => Promise.reject(new Error('EIO'));
    await recorder({ readBootId: () => Promise.reject(new Error('EACCES')) }).start();
    expect(file.kinds()).toEqual(['start', 'beat']);
  });

  it('starts also when the summary of the last run fails', async () => {
    // A tail that is not text makes the summary throw
    file.tail = () => Promise.resolve({ broken: true } as unknown as string);
    await recorder().start();

    expect(file.kinds()).toEqual(['start', 'beat']);
    expect(log.text('warn')).toContain('Could not tell how the last run of Chatter ended');
  });

  it('has no boot field on a computer with no boot ID', async () => {
    await recorder({ readBootId: () => Promise.resolve(null) }).start();
    expect(file.parsed()[0]).toEqual({ t: '2026-12-04T10:00:00.000Z', kind: 'start', version: '1.8.4', intervalSeconds: 30 });
  });
});

describe('FlightRecorder with a real heartbeat file', () => {
  const OTHER_BOOT_ID = '99999999-2345-6789-abcd-ef0123456789';
  let folder: string;
  let filePath: string;
  let log: CapturedLog;

  beforeEach(() => {
    folder = mkdtempSync(path.join(os.tmpdir(), 'flight-'));
    filePath = path.join(folder, 'flight', 'heartbeat.log');
    log = captureLog();
  });

  afterEach(() => {
    log.restore();
    rmSync(folder, { recursive: true, force: true });
  });

  /** A run of Chatter on the computer with the boot ID `bootId`. It writes to the same file as each other run. */
  function run(bootId: string) {
    const file = new HeartbeatFile(filePath);
    const heartbeat = new FlightRecorder({
      file,
      health: { read: () => Promise.resolve(READINGS), stop: () => undefined },
      version: '1.8.4',
      readBootId: () => Promise.resolve(bootId),
      store: memoryHeartbeatSettingStore(),
      environment: {},
    });
    return { file, heartbeat };
  }

  it('tells at the next start that the last run stopped normally', async () => {
    const first = run(BOOT_ID);
    await first.heartbeat.start();
    await first.heartbeat.stop();

    const second = run(BOOT_ID);
    await second.heartbeat.start();
    await second.heartbeat.stop();
    expect(log.text('info')).toContain('The last run of Chatter stopped normally computerRestarted=false');
    expect(log.text('warn')).toBe('');
  });

  it('tells at the next start that only Chatter restarted, when the run did not stop and the boot ID is the same', async () => {
    const first = run(BOOT_ID);
    await first.heartbeat.start();
    // Chatter ends with no stop: only the lines that are on the card stay
    await first.file.close();

    const second = run(BOOT_ID);
    await second.heartbeat.start();
    await second.heartbeat.stop();
    expect(log.text('warn')).toContain('Chatter restarted after the last heartbeat with no normal stop, but the computer did not restart');
    expect(log.text('warn')).toContain('computerRestarted=false');
  });

  it('tells at the next start that the computer restarted, when the run did not stop and the boot ID is new', async () => {
    const first = run(BOOT_ID);
    await first.heartbeat.start();
    await first.file.close();

    const second = run(OTHER_BOOT_ID);
    await second.heartbeat.start();
    await second.heartbeat.stop();
    expect(log.text('warn')).toContain('The computer restarted after the last heartbeat, and Chatter did not stop normally');
    expect(log.text('warn')).toContain('computerRestarted=true');
  });

  it('writes the boot ID of Linux in the start line, or none on a computer that has no boot ID', async () => {
    const bootIdFile = '/proc/sys/kernel/random/boot_id';
    const expected = existsSync(bootIdFile) ? readFileSync(bootIdFile, 'utf8').trim() : undefined;
    const heartbeat = FlightRecorder.forDataFolder(folder, { version: '1.8.4', store: memoryHeartbeatSettingStore(), environment: {} });
    await heartbeat.start();
    await heartbeat.stop();

    const start = JSON.parse(readFileSync(filePath, 'utf8').split('\n')[0]) as { kind: string; bootId?: string };
    expect(start.kind).toBe('start');
    expect(start.bootId).toBe(expected);
  });
});
