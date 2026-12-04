import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE } from '../auth/authRoutes.js';
import { loggedInAuth } from '../auth/testSupport.js';
import type { Auth } from '../auth/Auth.js';
import type { UserAccounts } from '../auth/userAccounts.js';
import { FlightRecorder, memoryHeartbeatSettingStore } from '../diagnostics/heartbeat/FlightRecorder.js';
import { HeartbeatFile } from '../diagnostics/heartbeat/HeartbeatFile.js';
import { captureAudit, captureLog, type CapturedAudit, type CapturedLog } from '../logging/testSupport.js';
import { errorOf, testApp } from './testSupport.js';

describe('heartbeat routes', () => {
  let auth: Auth;
  let accounts: UserAccounts;
  let cookie: string;
  let operatorCookie: string;
  let folder: string;
  let file: HeartbeatFile;
  let heartbeat: FlightRecorder;
  let log: CapturedLog;
  let audit: CapturedAudit;

  beforeAll(async () => {
    ({ auth, accounts, cookie } = await loggedInAuth());
    const login = { username: 'operator', password: 'test-password' };
    await accounts.add({ ...login, role: 'operator' });
    operatorCookie = `${SESSION_COOKIE}=${await auth.logIn(login, { userAgent: 'test browser', address: '127.0.0.1' })}`;
  });

  beforeEach(() => {
    folder = mkdtempSync(path.join(os.tmpdir(), 'heartbeat-routes-'));
    file = new HeartbeatFile(path.join(folder, 'heartbeat.log'), 20);
    heartbeat = new FlightRecorder({
      file, health: { read: () => Promise.reject(new Error('not in this test')), stop: () => undefined },
      version: '1.8.4', store: memoryHeartbeatSettingStore(), environment: {},
    });
    log = captureLog();
    audit = captureAudit();
  });

  afterEach(async () => {
    audit.restore();
    log.restore();
    await file.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const app = () => testApp({ auth, accounts, heartbeat });
  const request = (route: string, init: RequestInit = {}, as = cookie) =>
    app().request(route, { ...init, headers: { Cookie: as, 'Content-Type': 'application/json' } });

  it('only an admin can read, change or download the heartbeat', async () => {
    expect((await request('/api/heartbeat', {}, operatorCookie)).status).toBe(403);
    expect((await request('/api/heartbeat/download', {}, operatorCookie)).status).toBe(403);
    expect((await request('/api/heartbeat', { method: 'PUT', body: '{"detailed":true}' }, operatorCookie)).status).toBe(403);
    expect((await app().request('/api/heartbeat')).status).toBe(401);
  });

  it('gives the mode, and an admin can turn the detailed mode on and off, with an audit line', async () => {
    expect(await (await request('/api/heartbeat')).json()).toEqual({ on: true, detailed: false, detailedUntil: null, detailedByEnvironment: false, intervalSeconds: 30 });

    const res = await request('/api/heartbeat', { method: 'PUT', body: '{"detailed":true}' });
    expect(await res.json()).toEqual(expect.objectContaining({ detailed: true, detailedUntil: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) as string, intervalSeconds: 2 }));
    expect(log.text('info')).toContain('Detailed heartbeat on user=admin');
    expect(audit.lines.join('\n')).toContain('method=PUT route=/api/heartbeat status=200');
  });

  it('refuses a body that is not true or false', async () => {
    const res = await request('/api/heartbeat', { method: 'PUT', body: '{"detailed":"yes"}' });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe('detailed must be true or false');
  });

  it('downloads the two heartbeat files as one text file, the old lines first', async () => {
    await file.append('{"n":1}');
    await file.append('{"n":2}');
    await file.append('{"n":3}');

    const res = await request('/api/heartbeat/download');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="chatter-heartbeat-[0-9T-]+Z\.txt"$/);
    expect(await res.text()).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
  });

  it('gives 404 when there is no heartbeat file yet', async () => {
    const res = await request('/api/heartbeat/download');
    expect(res.status).toBe(404);
  });
});
