import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { z } from 'zod';
import { requirePermission, type LoggedInEnv } from '../auth/authRoutes.js';
import { webStreamOf } from '../archive/webStream.js';
import type { FlightRecorder } from '../diagnostics/heartbeat/FlightRecorder.js';
import { checkedJson } from './checks.js';
import { downloadName } from './logs.js';

const heartbeatSchema = z.object({ detailed: z.boolean({ error: 'detailed must be true or false' }) });

/**
 * Settings > Diagnostics: the heartbeat. See the mode, turn the detailed mode on or off, and download the heartbeat files.
 * Only an admin can do this. The change is in the audit log, as each change.
 */
export function heartbeatRoutes(heartbeat: FlightRecorder) {
  const canManageChatter = requirePermission('manage-chatter');
  return new Hono<LoggedInEnv>()
    .get('/heartbeat', canManageChatter, c => c.json(heartbeat.state))

    .put('/heartbeat', canManageChatter, checkedJson(heartbeatSchema), c =>
      c.json(heartbeat.setDetailed(c.req.valid('json').detailed, c.var.user.username)))

    .get('/heartbeat/download', canManageChatter, async c => {
      const files = await existingFiles(heartbeat.filePaths);
      if (files.length === 0) return c.json({ error: 'There is no heartbeat file yet' }, 404);
      // The files can have 4 MB together, so they go to the browser in parts, not whole in memory
      return c.body(webStreamOf(Readable.from(readFiles(files))), 200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${downloadName('heartbeat', new Date(), 'txt')}"`,
        'Cache-Control': 'no-store',
      });
    });
}

/** Each file with its size now: a file can grow while it is read, so only this many bytes are read */
async function existingFiles(filePaths: string[]): Promise<{ filePath: string; size: number }[]> {
  const files = await Promise.all(filePaths.map(filePath => stat(filePath).then(
    stats => (stats.isFile() ? { filePath, size: stats.size } : null),
    () => null,
  )));
  return files.filter(file => file !== null);
}

async function* readFiles(files: { filePath: string; size: number }[]): AsyncGenerator<Buffer> {
  for (const { filePath, size } of files) {
    if (size === 0) continue;
    yield* createReadStream(filePath, { start: 0, end: size - 1 }) as AsyncIterable<Buffer>;
  }
}
