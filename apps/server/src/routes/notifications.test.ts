import type { ChannelInput, NotificationChannel } from '@local-chatter/shared';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { AlertStore } from '../alerts/AlertStore.js';
import { loggedInAuth } from '../auth/testSupport.js';
import type { UserAccounts } from '../auth/userAccounts.js';
import { WARNING_MESSAGE } from '../notifications/channels/testSupport.js';
import { Notifications } from '../notifications/Notifications.js';
import { SettingsTable } from '../storage/settingsTable.js';
import { errorOf, testApp, type TestApp } from './testSupport.js';

const PASSWORD = 'a-good-password';

const slack: ChannelInput = {
  type: 'webhook', name: 'Slack', values: { url: 'https://hooks.slack.com/services/T0/B0/x', secret: 'hook-secret' },
  minSeverity: 'warning', machineIds: null, enabled: true,
};

describe('notification routes', () => {
  let app: TestApp;
  let accounts: UserAccounts;
  let adminCookie: string;
  let sentBodies: string[];
  let sentUrls: string[];
  let notifications: Notifications;

  beforeEach(async () => {
    const parts = await loggedInAuth();
    accounts = parts.accounts;
    adminCookie = parts.cookie;
    sentBodies = [];
    sentUrls = [];
    const db = new Database(':memory:');
    new AlertStore(db, Date.now());
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      sentUrls.push(String(url));
      sentBodies.push(String(init?.body));
      return new Response(null, { status: 200 });
    };
    notifications = new Notifications({
      db, settingsTable: new SettingsTable(db), machineName: () => null, fetch: fetch as typeof globalThis.fetch,
    });
    app = testApp({ auth: parts.auth, accounts, notifications });
  });

  function send(cookie: string, method: string, path: string, body?: unknown) {
    return app.request(`/api${path}`, {
      method,
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const asAdmin = (method: string, path: string, body?: unknown) => send(adminCookie, method, path, body);

  async function operatorCookie() {
    await accounts.add({ username: 'jo', password: PASSWORD, role: 'operator' });
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'jo', password: PASSWORD }),
    });
    return (res.headers.get('Set-Cookie') ?? '').split(';')[0];
  }

  async function addedChannel(input = slack): Promise<NotificationChannel> {
    return (await (await asAdmin('POST', '/notification-channels', input)).json()) as NotificationChannel;
  }

  it('needs a login', async () => {
    expect((await app.request('/api/notification-channels')).status).toBe(401);
  });

  it('is only for an admin, because the channels have the phone numbers of the shop', async () => {
    const cookie = await operatorCookie();
    const routes: [string, string, unknown?][] = [
      ['GET', '/notification-types'],
      ['GET', '/notification-channels'],
      ['POST', '/notification-channels', slack],
      ['POST', '/notification-channels/test', slack],
      ['PUT', '/notification-channels/some-id', slack],
      ['DELETE', '/notification-channels/some-id'],
      ['POST', '/notification-channels/some-id/test', slack],
      ['GET', '/notification-messages'],
      ['GET', '/notification-settings'],
      ['PUT', '/notification-settings', { linkBaseUrl: null, timeZone: null }],
    ];

    for (const [method, path, body] of routes) {
      expect([method, path, (await send(cookie, method, path, body)).status]).toEqual([method, path, 403]);
    }
    expect(sentBodies).toEqual([]);
  });

  it('refuses a body that is too large before it reads it', async () => {
    const res = await asAdmin('POST', '/notification-channels', { ...slack, name: 'x'.repeat(100_000) });

    expect(res.status).toBe(413);
  });

  it('gives the channel types and their fields', async () => {
    const types = (await (await asAdmin('GET', '/notification-types')).json()) as { id: string }[];

    expect(types.map(type => type.id)).toEqual(['twilio-sms', 'webhook', 'apprise', 'discord', 'telegram', 'ntfy']);
  });

  it('adds a channel and never sends its secret back', async () => {
    const res = await asAdmin('POST', '/notification-channels', slack);
    const list = await (await asAdmin('GET', '/notification-channels')).text();

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ name: 'Slack', hasSecret: { secret: true } });
    expect(list).toContain('Slack');
    expect(list).not.toContain('hook-secret');
  });

  it('refuses a channel with a wrong value, with the problem in plain words', async () => {
    const res = await asAdmin('POST', '/notification-channels', { ...slack, values: { url: 'ftp://example.com' } });

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatch(/http/);
  });

  it('refuses a body that is not a channel form', async () => {
    const res = await asAdmin('POST', '/notification-channels', { ...slack, minSeverity: 'info' });

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe('The level must be "warning" or "critical"');
  });

  it('changes a channel', async () => {
    const { id } = await addedChannel();

    const res = await asAdmin('PUT', `/notification-channels/${id}`, { ...slack, name: 'Night shift', values: { ...slack.values, secret: '' } });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, name: 'Night shift', hasSecret: { secret: true } });
  });

  it('ends the hold of a channel when the admin saves it, so the waiting messages go now', async () => {
    const { id } = await addedChannel();
    const { outbox } = notifications;
    const now = Date.now();
    const message = outbox.queue({ channelId: id, alertId: 1, message: WARNING_MESSAGE }, now);
    outbox.takeDue(now);
    outbox.markRetry(message, 'Too many requests.', now + 60 * 60_000);

    await asAdmin('PUT', `/notification-channels/${id}`, { ...slack, values: { ...slack.values, secret: '' } });

    expect(outbox.takeDue(Date.now()).map(entry => entry.id)).toEqual([message]);
  });

  describe('ignore patterns', () => {
    it('saves the patterns trimmed, and each pattern one time, because case does not change a match', async () => {
      const res = await asAdmin('POST', '/notification-channels', { ...slack, ignorePatterns: [' Door open ', 'door open', 'Door open', 'Program 9*'] });

      expect(res.status).toBe(201);
      expect(((await res.json()) as NotificationChannel).ignorePatterns).toEqual(['Door open', 'Program 9*']);
    });

    it('saves no patterns when the body has none', async () => {
      expect((await addedChannel()).ignorePatterns).toEqual([]);
    });

    it('keeps the saved patterns when a change has no patterns', async () => {
      const { id } = await addedChannel({ ...slack, ignorePatterns: ['Door open'] });

      const res = await asAdmin('PUT', `/notification-channels/${id}`, { ...slack, enabled: false });

      expect(await res.json()).toMatchObject({ enabled: false, ignorePatterns: ['Door open'] });
    });

    it.each([
      [['*'], 'This pattern matches each message. To stop all messages, turn the channel off.'],
      [['  '], 'A pattern cannot be empty'],
      [['x'.repeat(101)], 'A pattern can have at most 100 characters'],
      [Array.from({ length: 21 }, (_, index) => `Pattern ${index}`), 'A channel can have at most 20 ignore patterns'],
    ])('refuses the patterns %o', async (ignorePatterns, error) => {
      const res = await asAdmin('POST', '/notification-channels', { ...slack, ignorePatterns });

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe(error);
    });
  });

  it('tells when a channel to change, test or delete is not there', async () => {
    expect((await asAdmin('PUT', '/notification-channels/missing', slack)).status).toBe(404);
    expect((await asAdmin('POST', '/notification-channels/missing/test', slack)).status).toBe(404);
    expect((await asAdmin('DELETE', '/notification-channels/missing')).status).toBe(404);
  });

  it('deletes a channel', async () => {
    const { id } = await addedChannel();

    expect((await asAdmin('DELETE', `/notification-channels/${id}`)).status).toBe(204);
    expect(await (await asAdmin('GET', '/notification-channels')).json()).toEqual([]);
  });

  it('sends a test from a form that is not saved', async () => {
    const res = await asAdmin('POST', '/notification-channels/test', slack);

    expect(await res.json()).toEqual({ ok: true, detail: expect.any(String) });
    expect(sentBodies).toHaveLength(1);
  });

  it('sends a test of a saved channel, and shows it in the message list of the channel', async () => {
    const { id } = await addedChannel();

    await asAdmin('POST', `/notification-channels/${id}/test`, { ...slack, values: { ...slack.values, secret: '' } });
    const messages = await (await asAdmin('GET', `/notification-messages?channel=${id}`)).json();

    expect(messages).toEqual([expect.objectContaining({ channelId: id, kind: 'test', status: 'sent' })]);
    expect(JSON.stringify(messages)).not.toContain('hook-secret');
  });

  it('gives no secret in the result of a test', async () => {
    const { id } = await addedChannel();

    const result = await (await asAdmin('POST', `/notification-channels/${id}/test`, { ...slack, values: { ...slack.values, secret: '' } })).text();

    expect(result).not.toContain('hook-secret');
  });

  // F-10: a saved secret must not go to an address that the admin typed wrong (decision D3)
  describe('a saved secret and a new address', () => {
    interface Case {
      input: ChannelInput;
      urlKey: string;
      newUrl: string;
      secretKey: string;
      secret: string;
      error: string;
    }

    const NEW_SECRET = 'new-secret';
    const routing = { minSeverity: 'warning', machineIds: null, enabled: true } as const;
    const cases: Record<string, Case> = {
      webhook: {
        input: { ...slack, values: { url: 'https://hooks.slack.com/services/T0/B0/x', secret: 'hook-secret' } },
        urlKey: 'url', newUrl: 'https://hooks.example.net/in', secretKey: 'secret', secret: 'hook-secret',
        error: 'Type the Secret again. You changed the Web address. Chatter does not send a saved secret to a new address. '
          + 'To use no secret, select Delete the saved secret.',
      },
      ntfy: {
        input: {
          type: 'ntfy', name: 'Phones', ...routing,
          values: { topic: 'shop-alerts', url: 'https://ntfy.shop.lan', token: 'tk_saved' },
        },
        urlKey: 'url', newUrl: 'https://ntfy.other.lan', secretKey: 'token', secret: 'tk_saved',
        error: 'Type the Access token again. You changed the Server. Chatter does not send a saved secret to a new address. '
          + 'To use no secret, select Delete the saved secret.',
      },
      apprise: {
        input: {
          type: 'apprise', name: 'Apprise', ...routing,
          values: { url: 'http://apprise.lan:8000/notify/chatter', username: 'chatter', password: 'apprise-saved' },
        },
        urlKey: 'url', newUrl: 'http://apprise.other.lan:8000/notify/chatter', secretKey: 'password', secret: 'apprise-saved',
        error: 'Type the Password again. You changed the Apprise address. Chatter does not send a saved secret to a new address. '
          + 'To use no secret, select Delete the saved secret.',
      },
    };

    describe.each(Object.entries(cases))('the %s channel type', (_type, { input, urlKey, newUrl, secretKey, secret, error }) => {
      const withValues = (values: Record<string, string>): ChannelInput => ({ ...input, values: { ...input.values, ...values } });
      const movedForm = withValues({ [urlKey]: newUrl, [secretKey]: '' });
      let id: string;

      beforeEach(async () => {
        ({ id } = await addedChannel(input));
        sentUrls = [];
      });

      const savedValues = () => notifications.channels.forSending(id)?.values;

      it('refuses to save a new address with no secret, and saves nothing', async () => {
        const res = await asAdmin('PUT', `/notification-channels/${id}`, { ...movedForm, name: 'Renamed' });

        expect(res.status).toBe(400);
        expect(await errorOf(res)).toBe(error);
        expect(notifications.channels.get(id)?.name).toBe(input.name);
        expect(savedValues()).toMatchObject({ [urlKey]: input.values[urlKey], [secretKey]: secret });
      });

      it('refuses to test a new address with no secret, and sends nothing', async () => {
        const res = await asAdmin('POST', `/notification-channels/${id}/test`, movedForm);

        expect(res.status).toBe(400);
        expect(await errorOf(res)).toBe(error);
        expect(sentUrls).toEqual([]);
        expect(await (await asAdmin('GET', `/notification-messages?channel=${id}`)).json()).toEqual([]);
      });

      it('saves and tests a new address with the new secret that comes with it', async () => {
        const form = withValues({ [urlKey]: newUrl, [secretKey]: NEW_SECRET });

        const saved = await asAdmin('PUT', `/notification-channels/${id}`, form);
        const tested = await asAdmin('POST', `/notification-channels/${id}/test`, form);

        expect(saved.status).toBe(200);
        expect(savedValues()).toMatchObject({ [urlKey]: newUrl, [secretKey]: NEW_SECRET });
        expect(await tested.json()).toMatchObject({ ok: true });
        expect(sentUrls).toHaveLength(1);
        expect(sentUrls[0].startsWith(newUrl)).toBe(true);
      });

      it('saves a new address when the admin deletes the saved secret', async () => {
        const res = await asAdmin('PUT', `/notification-channels/${id}`, { ...movedForm, clearSecrets: [secretKey] });

        expect(res.status).toBe(200);
        expect(savedValues()).toMatchObject({ [urlKey]: newUrl });
        expect(savedValues()).not.toHaveProperty(secretKey);
      });

      it('keeps the saved secret when the address does not change, also with spaces around it', async () => {
        const form = withValues({ [urlKey]: ` ${input.values[urlKey] as string} `, [secretKey]: '' });

        const saved = await asAdmin('PUT', `/notification-channels/${id}`, { ...form, name: 'Renamed' });
        const tested = await asAdmin('POST', `/notification-channels/${id}/test`, form);

        expect(saved.status).toBe(200);
        expect(savedValues()).toMatchObject({ [secretKey]: secret });
        expect(await tested.json()).toMatchObject({ ok: true });
      });
    });

    it('changes the address of a channel with no saved secret', async () => {
      const { id } = await addedChannel({ ...slack, values: { url: slack.values.url, secret: '' } });

      const res = await asAdmin('PUT', `/notification-channels/${id}`, { ...slack, values: { url: 'https://hooks.example.net/in', secret: '' } });

      expect(res.status).toBe(200);
      expect(notifications.channels.forSending(id)?.values).toEqual({ url: 'https://hooks.example.net/in' });
    });

    it('still gives a wrong form of a test as a result, not as an error of the request', async () => {
      const { id } = await addedChannel();

      const res = await asAdmin('POST', `/notification-channels/${id}/test`, { ...slack, values: { url: 'ftp://example.com' } });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: false, error: expect.stringMatching(/http/) });
    });
  });

  describe('settings', () => {
    it('has no link address and no time zone at first', async () => {
      expect(await (await asAdmin('GET', '/notification-settings')).json()).toEqual({ linkBaseUrl: null, timeZone: null });
    });

    it('saves the settings, and saves blank text as not set', async () => {
      const res = await asAdmin('PUT', '/notification-settings', { linkBaseUrl: ' ', timeZone: 'America/Chicago' });

      expect(await res.json()).toEqual({ linkBaseUrl: null, timeZone: 'America/Chicago' });
    });

    it.each([
      [{ linkBaseUrl: 'chatter.local', timeZone: null }, /must start with http:\/\/ or https:\/\/, for example http:\/\/chatter\.local$/],
      [{ linkBaseUrl: null, timeZone: 'Mars/Olympus' }, /does not know this time zone/],
      [{ linkBaseUrl: 'http://admin:pw@chatter.local', timeZone: null }, /must not have a user name or password/],
    ])('refuses %o', async (body, error) => {
      const res = await asAdmin('PUT', '/notification-settings', body);

      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatch(error);
    });
  });
});
