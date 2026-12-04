import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureLog, type CapturedLog } from '../../logging/testSupport.js';
import type { FocasCallEvent } from '../../machines/fanuc/focasThread.js';
import { FlightRecorder, memoryHeartbeatSettingStore, type FlightRecorderParts, type HeartbeatSink } from './FlightRecorder.js';
import type { HealthReadings } from './healthReadings.js';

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

    expect(heartbeat.setDetailed(true, 'admin')).toEqual({ on: true, detailed: true, detailedByEnvironment: false, intervalSeconds: 2 });
    expect(store.read()).toBe('on');
    expect(log.text('info')).toContain('Detailed heartbeat on user=admin');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(file.kinds().filter(kind => kind === 'beat')).toHaveLength(3);

    heartbeat.setDetailed(false, 'admin');
    expect(store.read()).toBe('off');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(file.kinds().filter(kind => kind === 'beat')).toHaveLength(3);
  });

  it('keeps the detailed mode of the settings after a restart', async () => {
    const store = memoryHeartbeatSettingStore();
    store.write('on');
    expect(recorder({ store }).state).toMatchObject({ detailed: true, intervalSeconds: 2 });
  });

  it('is detailed with HEARTBEAT=detailed, also when the switch is off', () => {
    const heartbeat = recorder({ environment: { HEARTBEAT: 'detailed' } });
    expect(heartbeat.setDetailed(false, 'admin')).toEqual({ on: true, detailed: true, detailedByEnvironment: true, intervalSeconds: 2 });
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
