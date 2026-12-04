import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureLog, type CapturedLog } from '../../logging/testSupport.js';
import { HeartbeatFile } from './HeartbeatFile.js';

describe('HeartbeatFile', () => {
  let folder: string;
  let filePath: string;
  let log: CapturedLog;

  beforeEach(() => {
    folder = mkdtempSync(path.join(os.tmpdir(), 'heartbeat-'));
    filePath = path.join(folder, 'flight', 'heartbeat.log');
    log = captureLog();
  });

  afterEach(() => {
    log.restore();
    rmSync(folder, { recursive: true, force: true });
  });

  it('makes the folder, and adds each line to the end of the file', async () => {
    writeFileSync(path.join(folder, 'other'), '');
    const file = new HeartbeatFile(filePath);
    await file.append('one');
    await file.append('two');
    await file.close();

    const again = new HeartbeatFile(filePath);
    await again.append('three');
    await again.close();
    expect(readFileSync(filePath, 'utf8')).toBe('one\ntwo\nthree\n');
  });

  it('writes the lines in order, also when they come faster than the card', async () => {
    const file = new HeartbeatFile(filePath);
    await Promise.all(['a', 'b', 'c', 'd'].map(line => file.append(line)));
    await file.close();
    expect(readFileSync(filePath, 'utf8')).toBe('a\nb\nc\nd\n');
  });

  it('moves a full file to .1, so the two files keep at most twice the limit', async () => {
    const file = new HeartbeatFile(filePath, 10);
    await file.append('12345');
    await file.append('67890');
    await file.append('abcde');
    await file.append('fghij');
    await file.close();

    expect(readFileSync(`${filePath}.1`, 'utf8')).toBe('abcde\n');
    expect(readFileSync(filePath, 'utf8')).toBe('fghij\n');
    expect(file.filePaths).toEqual([`${filePath}.1`, filePath]);
  });

  it('drops lines when too many wait for the card, and writes how many', async () => {
    const file = new HeartbeatFile(filePath, undefined, 2);
    const writes = ['1', '2', '3', '4', '5'].map(line => file.append(line));
    await Promise.all(writes);
    await file.append('6');
    await file.close();

    const lines = readFileSync(filePath, 'utf8').trim().split('\n');
    expect(lines[0]).toBe('1');
    expect(lines).toContain('6');
    expect(lines.some(line => /"kind":"dropped","lines":\d/.test(line))).toBe(true);
  });

  it('does not throw when the file cannot be written, and warns only once', async () => {
    writeFileSync(path.join(folder, 'flight'), 'a file, not a folder');
    const file = new HeartbeatFile(filePath);
    await file.append('one');
    await file.append('two');
    await file.close();

    expect(existsSync(filePath)).toBe(false);
    expect(log.lines.filter(line => line.text.includes('The heartbeat file cannot be written'))).toHaveLength(1);
  });

  it('reads the last lines of both files, the old file first', async () => {
    const file = new HeartbeatFile(filePath, 10);
    expect(await file.tail(100)).toBe('');
    await file.append('12345');
    await file.append('67890');
    await file.append('abcde');
    await file.close();
    expect(await file.tail(100)).toBe('67890\nabcde\n');
    expect(await file.tail(8)).toBe('0\nabcde\n');
  });
});
