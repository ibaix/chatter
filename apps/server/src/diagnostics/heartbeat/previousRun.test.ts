import { describe, expect, it } from 'vitest';
import { summarizePreviousRun } from './previousRun.js';

const BOOT_1 = '11111111-aaaa-bbbb-cccc-000000000001';
const BOOT_2 = '22222222-aaaa-bbbb-cccc-000000000002';
const NOW = Date.parse('2026-12-04T10:10:00.000Z');

const line = (value: object) => JSON.stringify(value);
const start = line({ t: '2026-12-04T10:00:00.000Z', kind: 'start', boot: '11111111', bootId: BOOT_1, version: '1.8.4' });
const beat = line({
  t: '2026-12-04T10:00:30.000Z', kind: 'beat', boot: '11111111', sysUp: 95.2, memAvailableKb: 21000, underVoltage: true,
  load: [3.5, 1.2, 0.4], cpuTempC: 70.1, rssKb: 150000, loopMaxMs: 820,
  focas: [{ machine: 'fanuc_1', call: 'connect', host: '192.168.0.101', ms: 9000 }],
});
const breadcrumb = line({ t: '2026-12-04T10:00:31.000Z', kind: 'focas', boot: '11111111', phase: 'start', machine: 'fanuc_1', call: 'connect' });

describe('summarizePreviousRun', () => {
  it('says nothing when there is no earlier heartbeat', () => {
    expect(summarizePreviousRun('', BOOT_1, NOW)).toBeNull();
    expect(summarizePreviousRun('not json\n', BOOT_1, NOW)).toBeNull();
  });

  it('tells that the whole computer restarted, with the last values before it stopped', () => {
    const summary = summarizePreviousRun([start, beat, breadcrumb, ''].join('\n'), BOOT_2, NOW, 60);

    expect(summary?.level).toBe('warn');
    expect(summary?.message).toBe('The computer restarted after the last heartbeat, and Chatter did not stop normally');
    expect(summary?.context).toEqual({
      computerRestarted: true,
      lastLineAt: '2026-12-04T10:00:31.000Z',
      lastHeartbeatAt: '2026-12-04T10:00:30.000Z',
      computerStartedAt: '2026-12-04T10:09:00.000Z',
      memAvailableKb: 21000,
      underVoltage: true,
      load: '3.5 1.2 0.4',
      cpuTempC: 70.1,
      rssKb: 150000,
      loopMaxMs: 820,
      computerUptimeSeconds: 95.2,
      focasInFlight: 'fanuc_1 connect 192.168.0.101 (9.0 s)',
    });
  });

  it('tells that only Chatter restarted when the boot ID is the same', () => {
    const summary = summarizePreviousRun([start, beat].join('\n'), BOOT_1, NOW);
    expect(summary?.level).toBe('warn');
    expect(summary?.message).toBe('Chatter restarted after the last heartbeat with no normal stop, but the computer did not restart');
    expect(summary?.context.computerRestarted).toBe(false);
  });

  it('says that the last run stopped normally', () => {
    const stop = line({ t: '2026-12-04T10:01:00.000Z', kind: 'stop', boot: '11111111' });
    const summary = summarizePreviousRun([start, beat, stop].join('\n'), BOOT_2, NOW);
    expect(summary).toEqual({
      level: 'info',
      message: 'The last run of Chatter stopped normally',
      context: { computerRestarted: true, lastLineAt: '2026-12-04T10:01:00.000Z' },
    });
  });

  it('skips a last line that a power cut left as zero bytes, or cut in the middle', () => {
    const summary = summarizePreviousRun(`${start}\n${beat}\n${'\0'.repeat(300)}\n{"t":"2026-12-04T10:01`, BOOT_2, NOW);
    expect(summary?.context.lastLineAt).toBe('2026-12-04T10:00:30.000Z');
  });

  it('tells no FOCAS call when none ran, and does not know about a restart without a boot ID', () => {
    const quiet = line({ t: '2026-12-04T10:00:30.000Z', kind: 'beat', focas: [] });
    const summary = summarizePreviousRun(quiet, null, NOW);
    expect(summary?.message).toBe('Chatter did not stop normally after the last heartbeat');
    expect(summary?.context).toEqual({
      lastLineAt: '2026-12-04T10:00:30.000Z', lastHeartbeatAt: '2026-12-04T10:00:30.000Z', focasInFlight: 'none',
    });
  });

  it('does not give the values of a heartbeat from before the last start', () => {
    const stop = line({ t: '2026-12-04T10:01:00.000Z', kind: 'stop', boot: '11111111' });
    const startAgain = line({ t: '2026-12-04T10:02:00.000Z', kind: 'start', boot: '11111111', bootId: BOOT_1, version: '1.8.4' });
    const summary = summarizePreviousRun([beat, stop, startAgain].join('\n'), BOOT_1, NOW);

    expect(summary).toEqual({
      level: 'warn',
      message: 'Chatter restarted after the last heartbeat with no normal stop, but the computer did not restart',
      context: { computerRestarted: false, lastLineAt: '2026-12-04T10:02:00.000Z' },
    });
  });

  it('leaves out each value of the wrong type, and does not throw', () => {
    const broken = line({
      t: '2026-12-04T10:00:30.000Z', kind: 'beat', boot: 7, sysUp: '95', memAvailableKb: 'low', underVoltage: 'yes',
      load: 'high', cpuTempC: null, rssKb: [1], loopMaxMs: {}, focas: 'none',
    });
    const summary = summarizePreviousRun(broken, BOOT_1, NOW);
    expect(summary).toEqual({
      level: 'warn',
      message: 'Chatter did not stop normally after the last heartbeat',
      context: { lastLineAt: '2026-12-04T10:00:30.000Z', lastHeartbeatAt: '2026-12-04T10:00:30.000Z' },
    });
  });

  it('leaves out a load that is not three numbers, and a FOCAS call that is not whole', () => {
    const odd = line({
      t: '2026-12-04T10:00:30.000Z', kind: 'beat', load: [1, 'x', 2],
      focas: [null, 'connect', { machine: 'fanuc_1' }, { machine: 'fanuc_2', call: 'readStatus', ms: 1500 }],
    });
    expect(summarizePreviousRun(odd, null, NOW)?.context).toEqual({
      lastLineAt: '2026-12-04T10:00:30.000Z', lastHeartbeatAt: '2026-12-04T10:00:30.000Z', focasInFlight: 'fanuc_2 readStatus (1.5 s)',
    });
  });

  it('skips a line whose time is not text, or that is not an object', () => {
    expect(summarizePreviousRun('{"t":5,"kind":"stop"}\n[1,2]\n', BOOT_1, NOW)).toBeNull();
  });
});
