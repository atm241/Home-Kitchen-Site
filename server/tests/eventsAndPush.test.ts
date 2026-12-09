import http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pool from '../src/config/database';
import { emitHouseholdSync, SyncEvent } from '../src/services/householdEvents';
import { PushPayload, PushSender } from '../src/services/pushService';
import { runPushDigest } from '../src/services/pushScheduler';
import { app, signUp, TestUser } from './helpers';

interface SseConnection {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  events: SyncEvent[];
  waitForEvents: (count: number, timeoutMs?: number) => Promise<SyncEvent[]>;
  close: () => Promise<void>;
}

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Opens a live SSE connection to GET /api/events?ticket=... and resolves once connected. */
function openSse(ticket: string): Promise<SseConnection> {
  return new Promise((resolve, reject) => {
    const url = new URL(`/api/events?ticket=${encodeURIComponent(ticket)}`, baseUrl);
    const req = http.get(url, (res) => {
      const events: SyncEvent[] = [];
      let buffer = '';
      let settled = false;
      const waiters: Array<{ count: number; resolve: (ev: SyncEvent[]) => void }> = [];

      const flushWaiters = () => {
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (events.length >= waiters[i].count) {
            const w = waiters.splice(i, 1)[0];
            w.resolve([...events]);
          }
        }
      };

      const close = () =>
        new Promise<void>((done) => {
          if (res.destroyed) return done();
          res.once('close', () => done());
          res.destroy();
          req.destroy();
        });

      const waitForEvents = (count: number, timeoutMs = 3000) => {
        if (events.length >= count) return Promise.resolve([...events]);
        return new Promise<SyncEvent[]>((resWait, rejWait) => {
          const timer = setTimeout(() => {
            rejWait(new Error(`Timed out waiting for ${count} SSE event(s); received ${events.length}`));
          }, timeoutMs);
          timer.unref();
          waiters.push({
            count,
            resolve: (ev) => {
              clearTimeout(timer);
              resWait(ev);
            },
          });
        });
      };

      const conn: SseConnection = {
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
        events,
        waitForEvents,
        close,
      };

      if (res.statusCode !== 200) {
        settled = true;
        res.resume();
        resolve(conn);
        return;
      }

      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!frame || frame.startsWith(':')) continue;
          const lines = frame.split('\n');
          const eventLine = lines.find((l) => l.startsWith('event:'));
          const dataLine = lines.find((l) => l.startsWith('data:'));
          if (eventLine?.slice(6).trim() === 'connected') {
            if (!settled) {
              settled = true;
              resolve(conn);
            }
            continue;
          }
          if (dataLine) {
            events.push(JSON.parse(dataLine.slice(5).trim()) as SyncEvent);
            flushWaiters();
          }
        }
      });

      res.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });

    req.on('error', (err) => reject(err));
  });
}

describe('Live household sync (SSE)', () => {
  it('requires auth for ticket issuance and enforces single-use tickets', async () => {
    const unauth = await request(app).post('/api/events/ticket');
    expect(unauth.status).toBe(401);

    const noTicket = await request(app).get('/api/events');
    expect(noTicket.status).toBe(401);

    const bogus = await request(app).get('/api/events?ticket=not-a-real-ticket');
    expect(bogus.status).toBe(401);

    const user = await signUp();
    const ticketRes = await user.api.post('/api/events/ticket');
    expect(ticketRes.status).toBe(200);
    expect(typeof ticketRes.body.ticket).toBe('string');
    expect(ticketRes.body.ticket.length).toBeGreaterThanOrEqual(20);

    const sse = await openSse(ticketRes.body.ticket);
    try {
      expect(sse.statusCode).toBe(200);
      expect(sse.headers['content-type']).toContain('text/event-stream');
      expect(sse.headers['cache-control']).toBe('no-cache');

      // Reusing the same ticket must fail with 401.
      const reuse = await request(app).get(`/api/events?ticket=${encodeURIComponent(ticketRes.body.ticket)}`);
      expect(reuse.status).toBe(401);
    } finally {
      await sse.close();
    }
  });

  it('delivers sync events to the same household and isolates other households', async () => {
    const houseA = await signUp({ name: 'Alice' });
    const houseB = await signUp({ name: 'Bob' });

    const ticketA = (await houseA.api.post('/api/events/ticket')).body.ticket as string;
    const ticketB = (await houseB.api.post('/api/events/ticket')).body.ticket as string;

    const sseA = await openSse(ticketA);
    const sseB = await openSse(ticketB);
    try {
      // Direct emitHouseholdSync reaches Household A only.
      emitHouseholdSync(houseA.householdId, 'grocery', houseA.userId);
      const first = await sseA.waitForEvents(1);
      expect(first[0]).toMatchObject({
        topic: 'grocery',
        actorUserId: houseA.userId,
      });
      expect(typeof first[0].ts).toBe('number');

      // Real mutation (adding a pantry item in Household A) also broadcasts to Household A.
      const ing = await houseA.api.post('/api/ingredients').send({ name: 'sse carrots', category: 'Produce' });
      expect(ing.status).toBe(201);
      const addPantry = await houseA.api.post('/api/pantry').send({
        ingredient_id: ing.body.id,
        quantity: 3,
        unit: 'count',
      });
      expect(addPantry.status).toBe(201);

      const second = await sseA.waitForEvents(2);
      expect(second[1]).toMatchObject({
        topic: 'pantry',
        actorUserId: houseA.userId,
      });

      // Give Household B a brief window to ensure nothing leaked across households.
      await new Promise((r) => setTimeout(r, 80));
      expect(sseB.events).toHaveLength(0);
    } finally {
      await sseA.close();
      await sseB.close();
    }
  });
});

describe('Web Push API (/api/push)', () => {
  it('auto-generates VAPID keys once and reuses them across requests', async () => {
    const user = await signUp();
    const first = await user.api.get('/api/push/config');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      configured: true,
      subscribed: false,
      notifyHour: 8,
      timezone: 'UTC',
    });
    expect(typeof first.body.publicKey).toBe('string');
    expect(first.body.publicKey.length).toBeGreaterThan(20);

    const second = await user.api.get('/api/push/config');
    expect(second.status).toBe(200);
    expect(second.body.publicKey).toBe(first.body.publicKey);

    const rows = await pool.query('SELECT id, public_key FROM push_vapid_keys');
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].public_key).toBe(first.body.publicKey);
  });

  it('subscribes, updates preferences, validates inputs, and unsubscribes', async () => {
    const user = await signUp();
    const endpoint = `https://fcm.googleapis.com/fcm/send/test-${user.userId}`;

    // Rejects non-https / localhost endpoints and bad hours / timezones.
    const badProto = await user.api.post('/api/push/subscribe').send({
      subscription: { endpoint: 'http://fcm.googleapis.com/x', keys: { p256dh: 'abc', auth: 'def' } },
    });
    expect(badProto.status).toBe(400);

    const badHost = await user.api.post('/api/push/subscribe').send({
      subscription: { endpoint: 'https://localhost/push', keys: { p256dh: 'abc', auth: 'def' } },
    });
    expect(badHost.status).toBe(400);

    const badHour = await user.api.post('/api/push/subscribe').send({
      subscription: { endpoint, keys: { p256dh: 'abc', auth: 'def' } },
      notifyHour: 25,
    });
    expect(badHour.status).toBe(400);

    const badTz = await user.api.post('/api/push/subscribe').send({
      subscription: { endpoint, keys: { p256dh: 'abc', auth: 'def' } },
      timezone: 'Mars/Olympus_Mons',
    });
    expect(badTz.status).toBe(400);

    // Valid subscribe
    const subRes = await user.api.post('/api/push/subscribe').send({
      subscription: { endpoint, keys: { p256dh: 'key-p256dh-1', auth: 'key-auth-1' } },
      notifyHour: 9,
      timezone: 'America/Denver',
    });
    expect(subRes.status).toBe(201);
    expect(subRes.body).toEqual({
      subscribed: true,
      notifyHour: 9,
      timezone: 'America/Denver',
    });

    const cfgAfterSub = await user.api.get('/api/push/config');
    expect(cfgAfterSub.body).toMatchObject({
      configured: true,
      subscribed: true,
      notifyHour: 9,
      timezone: 'America/Denver',
    });

    // Update preferences
    const prefRes = await user.api.patch('/api/push/preferences').send({
      notifyHour: 18,
      timezone: 'America/New_York',
      enabled: false,
    });
    expect(prefRes.status).toBe(200);
    expect(prefRes.body).toEqual({
      notifyHour: 18,
      timezone: 'America/New_York',
      enabled: false,
    });

    const cfgDisabled = await user.api.get('/api/push/config');
    expect(cfgDisabled.body).toMatchObject({
      subscribed: false,
      notifyHour: 18,
      timezone: 'America/New_York',
    });

    // POST /api/push/test with no enabled subscriptions returns { sent: 0 }
    const testRes = await user.api.post('/api/push/test');
    expect(testRes.status).toBe(200);
    expect(testRes.body).toEqual({ sent: 0 });

    // Unsubscribe specific endpoint
    const delRes = await user.api.delete('/api/push/subscribe').send({ endpoint });
    expect(delRes.status).toBe(200);
    expect(delRes.body).toEqual({ subscribed: false });

    const remaining = await pool.query('SELECT id FROM push_subscriptions WHERE user_id = $1', [user.userId]);
    expect(remaining.rows).toHaveLength(0);
  });
});

describe('Proactive push digest scheduler (runPushDigest)', () => {
  async function setupHouseholdWithAlerts(user: TestUser, today: string, mealDate: string, expiryDate: string) {
    // 1. Recipe using frozen chicken thighs -> thaw reminder due on `today`
    const recipeRes = await user.api.post('/api/recipes').send({
      name: 'Tikka Masala',
      servings: 2,
      instructions: 'Simmer.',
      ingredients: [{ name: 'chicken thighs', quantity: 1, unit: 'pound' }],
    });
    expect(recipeRes.status).toBe(201);
    const details = await user.api.get(`/api/recipes/${recipeRes.body.id}`);
    const chickenId = details.body.ingredients[0].ingredient_id as number;

    const frozenRes = await user.api.post('/api/pantry').send({
      ingredient_id: chickenId,
      quantity: 2,
      unit: 'pound',
      is_frozen: true,
      frozen_on: '2026-06-01',
      thaw_lead_days: 1,
    });
    expect(frozenRes.status).toBe(201);

    const mealRes = await user.api.post('/api/meals').send({
      recipe_id: recipeRes.body.id,
      meal_date: mealDate,
      meal_type: 'dinner',
      servings: 2,
    });
    expect(mealRes.status).toBe(201);

    // 2. Fresh pantry item expiring within 2 days of `today`
    const spinachIng = await user.api.post('/api/ingredients').send({ name: 'Spinach', category: 'Produce' });
    expect(spinachIng.status).toBe(201);
    const spinachRes = await user.api.post('/api/pantry').send({
      ingredient_id: spinachIng.body.id,
      quantity: 1,
      unit: 'bag',
      expiration_date: expiryDate,
    });
    expect(spinachRes.status).toBe(201);

    // 3. Fridge leftover expiring on `today`
    const leftoverRes = await user.api.post('/api/pantry/leftovers').send({
      name: 'Roast Veggies',
      servings_remaining: 2,
      storage_location: 'fridge',
      cooked_on: today,
      expiration_date: today,
    });
    expect(leftoverRes.status).toBe(201);
  }

  it('sends thaw + expiring alerts at matching notify_hour, deduplicates same day, and skips other hours', async () => {
    const user = await signUp();
    const today = '2026-07-10';
    const tomorrow = '2026-07-11';
    const inTwoDays = '2026-07-12';
    const endpoint = `https://fcm.googleapis.com/fcm/send/digest-${user.userId}`;

    await setupHouseholdWithAlerts(user, today, tomorrow, inTwoDays);
    const sub = await user.api.post('/api/push/subscribe').send({
      subscription: { endpoint, keys: { p256dh: 'p256-digest', auth: 'auth-digest' } },
      notifyHour: 8,
      timezone: 'UTC',
    });
    expect(sub.status).toBe(201);

    const deliveries: Array<{ endpoint: string; payload: PushPayload }> = [];
    const stubSender: PushSender = async (subscription, rawPayload) => {
      deliveries.push({ endpoint: subscription.endpoint, payload: JSON.parse(rawPayload) as PushPayload });
    };

    try {
      // Mismatched hour (07:00 UTC vs notifyHour 8): skipped, nothing sent.
      const wrongHour = await runPushDigest(new Date('2026-07-10T07:15:00Z'), stubSender);
      expect(deliveries.filter((d) => d.endpoint === endpoint)).toHaveLength(0);
      expect(wrongHour.skipped).toBeGreaterThanOrEqual(1);

      // Matching hour (08:15 UTC): sends 1 thaw + 1 expiring notification.
      const firstRun = await runPushDigest(new Date('2026-07-10T08:15:00Z'), stubSender);
      expect(firstRun.sent).toBeGreaterThanOrEqual(2);

      const ours = deliveries.filter((d) => d.endpoint === endpoint).map((d) => d.payload);
      expect(ours).toHaveLength(2);

      const thaw = ours.find((p) => p.tag === 'thaw');
      expect(thaw).toMatchObject({
        title: 'Time to thaw for dinner',
        url: '/plan',
      });
      expect(thaw?.body).toContain('chicken thighs');
      expect(thaw?.body).toContain('Tikka Masala');

      const expiring = ours.find((p) => p.tag === 'expiring');
      expect(expiring).toMatchObject({
        title: 'Use it up soon',
        url: '/pantry',
      });
      expect(expiring?.body).toContain('Roast Veggies');
      expect(expiring?.body).toContain('Spinach');

      // Second run in the same hour on the same day: deduplicated via push_sent_log!
      const countBefore = deliveries.length;
      const secondRun = await runPushDigest(new Date('2026-07-10T08:45:00Z'), stubSender);
      expect(deliveries.length).toBe(countBefore);
      expect(secondRun.skipped).toBeGreaterThanOrEqual(1);
    } finally {
      await user.api.delete('/api/push/subscribe');
    }
  });

  it('deletes subscriptions that return 410 Gone from the push service', async () => {
    const user = await signUp();
    const today = '2026-07-15';
    const endpoint = `https://fcm.googleapis.com/fcm/send/gone-${user.userId}`;

    const ing = await user.api.post('/api/ingredients').send({ name: 'Cilantro', category: 'Produce' });
    expect(ing.status).toBe(201);
    const pantryRes = await user.api.post('/api/pantry').send({
      ingredient_id: ing.body.id,
      quantity: 1,
      unit: 'bunch',
      expiration_date: today,
    });
    expect(pantryRes.status).toBe(201);

    const sub = await user.api.post('/api/push/subscribe').send({
      subscription: { endpoint, keys: { p256dh: 'p256-gone', auth: 'auth-gone' } },
      notifyHour: 10,
      timezone: 'UTC',
    });
    expect(sub.status).toBe(201);

    const goneSender: PushSender = async (subscription) => {
      if (subscription.endpoint === endpoint) {
        const err = new Error('Subscription expired') as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      }
    };

    try {
      await runPushDigest(new Date('2026-07-15T10:05:00Z'), goneSender);
      const rows = await pool.query('SELECT id FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
      expect(rows.rows).toHaveLength(0);
    } finally {
      await user.api.delete('/api/push/subscribe');
    }
  });
});
