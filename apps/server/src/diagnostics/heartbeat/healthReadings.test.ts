import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countTcpStates, HealthReader, readPressure } from './healthReadings.js';

/** A fake "/" of a Raspberry Pi, with the files that the heartbeat reads */
function writeFiles(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

const MEMINFO = `MemTotal:         427588 kB
MemFree:           12340 kB
MemAvailable:      45678 kB
Buffers:            1024 kB
SwapTotal:        102396 kB
SwapFree:          99000 kB
Dirty:               120 kB
`;

const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0200A8C0:A1B2 6500A8C0:2001 01 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 20 4 30 10 -1
   1: 0200A8C0:A1B3 6500A8C0:2001 02 00000000:00000000 00:00000000 00000000  1000        0 2 1 0 20 4 30 10 -1
   2: 0200A8C0:A1B4 6900A8C0:2001 02 00000000:00000000 00:00000000 00000000  1000        0 3 1 0 20 4 30 10 -1
   3: 0200A8C0:A1B5 6900A8C0:0015 01 00000000:00000000 00:00000000 00000000  1000        0 4 1 0 20 4 30 10 -1
   4: 00000000:0BB9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5 1 0 20 4 30 10 -1
`;

const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0000000000000000FFFF00000200A8C0:A1B6 0000000000000000FFFF00006500A8C0:2001 06 00000000:00000000 00:00000000 00000000  1000        0 6 1
`;

const PI_FILES = {
  'proc/uptime': '345.67 1200.00\n',
  'proc/meminfo': MEMINFO,
  'proc/loadavg': '1.50 0.75 0.30 2/180 4321\n',
  'proc/pressure/cpu': 'some avg10=1.25 avg60=0.50 avg300=0.10 total=1234\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
  'proc/pressure/memory': 'some avg10=12.50 avg60=3.00 avg300=1.00 total=99\nfull avg10=8.00 avg60=2.00 avg300=0.50 total=88\n',
  'proc/pressure/io': 'some avg10=40.00 avg60=10.00 avg300=2.00 total=77\nfull avg10=30.00 avg60=9.00 avg300=1.00 total=66\n',
  'proc/self/status': 'Name:\tnode\nThreads:\t17\nVmRSS:\t 90000 kB\n',
  'proc/net/tcp': TCP,
  'proc/net/tcp6': TCP6,
  'sys/class/thermal/thermal_zone0/temp': '61224\n',
  'sys/class/hwmon/hwmon0/name': 'cpu_thermal\n',
  'sys/class/hwmon/hwmon1/name': 'rpi_volt\n',
  'sys/class/hwmon/hwmon1/in0_lcrit_alarm': '1\n',
};

const MB = 1024 * 1024;

describe('HealthReader', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'health-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function reader(focasCalls = () => [{ machine: 'm1', call: 'connect', host: '192.168.0.101', ms: 9000 }]) {
    return new HealthReader({
      root,
      memoryUsage: () => ({ rss: 90 * MB, heapTotal: 0, heapUsed: 40 * MB, external: 2 * MB, arrayBuffers: MB }),
      uptime: () => 12.345,
      focasCalls,
    });
  }

  it('reads the memory, the load, the pressure, the temperature, the voltage, and the FOCAS calls of a Pi', async () => {
    writeFiles(root, PI_FILES);
    mkdirSync(path.join(root, 'proc/self/fd'), { recursive: true });
    for (const fd of ['0', '1', '2', '3']) writeFileSync(path.join(root, 'proc/self/fd', fd), '');

    const health = await reader().read();

    expect(health).toMatchObject({
      up: 12.3,
      sysUp: 345.7,
      rssKb: 92160,
      heapKb: 40960,
      externalKb: 2048,
      arrayBuffersKb: 1024,
      threads: 17,
      fds: 4,
      memAvailableKb: 45678,
      memFreeKb: 12340,
      swapFreeKb: 99000,
      dirtyKb: 120,
      load: [1.5, 0.75, 0.3],
      psi: { cpu: { some: 1.25, full: 0 }, memory: { some: 12.5, full: 8 }, io: { some: 40, full: 30 } },
      cpuTempC: 61.2,
      underVoltage: true,
      focasTcp: { ESTABLISHED: 1, SYN_SENT: 2, TIME_WAIT: 1 },
      focas: [{ machine: 'm1', call: 'connect', host: '192.168.0.101', ms: 9000 }],
    });
    expect(health.loopMaxMs).toBeTypeOf('number');
    expect(health.loopP99Ms).toBeTypeOf('number');
  });

  it('leaves out each value whose file is missing, as on a Mac, on Windows, or in some containers', async () => {
    const health = await reader(() => []).read();

    expect(Object.keys(health).sort()).toEqual(
      ['arrayBuffersKb', 'externalKb', 'focas', 'heapKb', 'loopMaxMs', 'loopP99Ms', 'rssKb', 'up'],
    );
  });

  it('says no under-voltage when the alarm is 0, and finds the voltage sensor once', async () => {
    writeFiles(root, { 'sys/class/hwmon/hwmon3/name': 'rpi_volt\n', 'sys/class/hwmon/hwmon3/in0_lcrit_alarm': '0\n' });
    const health = reader();
    expect((await health.read()).underVoltage).toBe(false);

    writeFiles(root, { 'sys/class/hwmon/hwmon3/in0_lcrit_alarm': '1\n' });
    expect((await health.read()).underVoltage).toBe(true);
  });

  it('measures the event loop delay only after start, so a heartbeat that is off costs nothing', async () => {
    const monitor = vi.fn(monitorEventLoopDelay);
    const health = new HealthReader({ root, monitorLoopDelay: monitor });
    expect(monitor).not.toHaveBeenCalled();
    expect(await health.read()).toMatchObject({ loopMaxMs: 0, loopP99Ms: 0 });

    health.start();
    health.start();
    expect(monitor).toHaveBeenCalledTimes(1);
    health.stop();
  });

  it('skips a value that is not a number', async () => {
    writeFiles(root, { 'proc/uptime': 'garbage\n', 'proc/loadavg': 'x y z\n', 'sys/class/thermal/thermal_zone0/temp': '\n' });
    const health = await reader().read();
    expect(health).not.toHaveProperty('sysUp');
    expect(health).not.toHaveProperty('load');
    expect(health).not.toHaveProperty('cpuTempC');
  });
});

describe('readPressure', () => {
  it('reads avg10 of the some and full lines', () => {
    expect(readPressure('some avg10=2.50 avg60=1.00 avg300=0.00 total=1\n')).toEqual({ some: 2.5 });
    expect(readPressure('')).toBeUndefined();
  });
});

describe('countTcpStates', () => {
  it('counts only the connections to the port, by state', () => {
    expect(countTcpStates([TCP, TCP6], 8193)).toEqual({ ESTABLISHED: 1, SYN_SENT: 2, TIME_WAIT: 1 });
    expect(countTcpStates([TCP], 21)).toEqual({ ESTABLISHED: 1 });
    expect(countTcpStates([], 8193)).toEqual({});
  });
});
