import { promises as fs } from 'node:fs';

/**
 * The last `limitBytes` of the files together, in their order (for a log: the old file first),
 * or null when none of the files is there. Only the end of each file is read, so a large log does not fill the memory.
 */
export async function readTailOfFiles(files: string[], limitBytes: number): Promise<string | null> {
  const parts = await Promise.all(files.map(file => readTail(file, limitBytes)));
  if (parts.every(part => part === null)) return null;
  const text = parts.map(part => part ?? '').join('');
  return text.length > limitBytes ? text.slice(text.length - limitBytes) : text;
}

async function readTail(file: string, limitBytes: number): Promise<string | null> {
  const handle = await fs.open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, limitBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}
