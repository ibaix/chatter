import { mkdir, open, rename, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { readTailOfFiles } from '../../logging/fileTail.js';
import { createLogger } from '../../logging/logger.js';

const log = createLogger('heartbeat');

/**
 * The size of one heartbeat file. With the old file, the heartbeat takes at most 4 MB on the card.
 * A line has about 500 bytes. So the two files keep about 2.5 days of lines each 30 seconds, or about 4 hours of lines each 2 seconds.
 */
const HEARTBEAT_FILE_BYTES = 2 * 1024 * 1024;
/** Lines that wait for the card. When the card is too slow, more lines are dropped, so the memory stays low. */
const MAX_PENDING_LINES = 20;

/**
 * The heartbeat file in the data volume. Each line goes to the card (fdatasync) before the next one,
 * so a power cut loses at most the line that was written at that moment.
 * The writes are async and wait in a queue, so a slow card (an fsync can take 100 ms) never holds up the polls of the machines.
 * When the file is full, it becomes `<name>.1` (the old one is deleted), and a new file starts.
 * A file that cannot be written does not stop the server: it logs one warning, and tries again at the next line.
 */
export class HeartbeatFile {
  private handle: FileHandle | null = null;
  private size = 0;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private dropped = 0;
  private isFailing = false;

  constructor(readonly filePath: string, private readonly maxBytes = HEARTBEAT_FILE_BYTES, private readonly maxPending = MAX_PENDING_LINES) {}

  /** The old file first, then the current file */
  get filePaths(): string[] {
    return [`${this.filePath}.1`, this.filePath];
  }

  /**
   * Add a line. The promise ends when the line is on the card, or when the write failed. It never rejects.
   * With `keep`, the line is never dropped: the stop line must be in the file, so the next start knows that this run ended normally.
   */
  append(line: string, { keep = false }: { keep?: boolean } = {}): Promise<void> {
    if (!keep && this.pending >= this.maxPending) {
      this.dropped++;
      return this.queue;
    }
    // The count goes before the next line that is kept, so the file tells where the lines are missing
    return this.enqueue(this.droppedLine() + line);
  }

  /** The last `limitBytes` of the two files, the old file first, or '' when there is none */
  async tail(limitBytes: number): Promise<string> {
    return (await readTailOfFiles(this.filePaths, limitBytes)) ?? '';
  }

  /** Write the lines that wait, and the count of the lines that were dropped after the last line, then close the file */
  async close(): Promise<void> {
    const dropped = this.droppedLine();
    if (dropped) void this.enqueue(dropped.slice(0, -1));
    await this.queue;
    await this.closeHandle();
  }

  private enqueue(text: string): Promise<void> {
    this.pending++;
    this.queue = this.queue.then(() => this.write(text)).finally(() => { this.pending--; });
    return this.queue;
  }

  /** The line that tells how many lines were dropped since the last line that was kept, or '' */
  private droppedLine(): string {
    if (this.dropped === 0) return '';
    const line = `${JSON.stringify({ t: new Date().toISOString(), kind: 'dropped', lines: this.dropped })}\n`;
    this.dropped = 0;
    return line;
  }

  private async write(line: string): Promise<void> {
    try {
      const bytes = Buffer.from(`${line}\n`);
      let handle = await this.openHandle();
      if (this.size > 0 && this.size + bytes.length > this.maxBytes) handle = await this.rotate();
      await handle.write(bytes);
      await handle.datasync();
      this.size += bytes.length;
      if (this.isFailing) log.info('The heartbeat file works again', { file: this.filePath });
      this.isFailing = false;
    } catch (error) {
      if (!this.isFailing) log.warn('The heartbeat file cannot be written', { file: this.filePath, error });
      this.isFailing = true;
      await this.closeHandle();
    }
  }

  private async openHandle(): Promise<FileHandle> {
    if (this.handle) return this.handle;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const handle = await open(this.filePath, 'a', 0o600);
    this.size = (await handle.stat()).size;
    this.handle = handle;
    return handle;
  }

  private async rotate(): Promise<FileHandle> {
    await this.closeHandle();
    await rename(this.filePath, `${this.filePath}.1`);
    return this.openHandle();
  }

  private async closeHandle(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    await handle?.close().catch(() => undefined);
  }
}
