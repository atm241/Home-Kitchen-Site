// Web Push subscription & preference endpoints.
//
// The client asks GET /api/push/config for the server's public VAPID key and
// current subscription state, registers the browser's PushSubscription via
// POST /api/push/subscribe, adjusts the daily digest hour/timezone via
// PATCH /api/push/preferences, and can remove or test its subscription.
import express, { Request, Response } from 'express';
import pool from '../config/database';
import { intInRange } from '../utils/validate';
import {
  getVapidKeys,
  isAcceptablePushEndpoint,
  PushTarget,
  sendPushNotification,
} from '../services/pushService';

const router = express.Router();

const DEFAULT_NOTIFY_HOUR = 8;
const DEFAULT_TIMEZONE = 'UTC';
const MAX_KEY_LENGTH = 512;

function isValidTimezone(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw });
    return true;
  } catch {
    return false;
  }
}

function isValidKey(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.trim().length > 0 && raw.length <= MAX_KEY_LENGTH;
}

// Public VAPID key + current user's subscription state and preferences.
router.get('/config', async (req: Request, res: Response) => {
  try {
    const [{ publicKey }, subs] = await Promise.all([
      getVapidKeys(),
      pool.query(
        `SELECT enabled, notify_hour, timezone
         FROM push_subscriptions
         WHERE user_id = $1 AND household_id = $2
         ORDER BY enabled DESC, created_at DESC, id DESC`,
        [req.userId, req.householdId]
      ),
    ]);
    const latest = subs.rows[0];
    const subscribed = subs.rows.some((row) => Boolean(row.enabled));
    res.json({
      configured: true,
      publicKey,
      subscribed,
      notifyHour: latest ? Number(latest.notify_hour) : DEFAULT_NOTIFY_HOUR,
      timezone: latest ? String(latest.timezone) : DEFAULT_TIMEZONE,
    });
  } catch (error) {
    console.error('Error loading push config:', error);
    res.status(500).json({ error: 'Failed to load push configuration' });
  }
});

// Save or refresh a browser push subscription for the current user.
router.post('/subscribe', async (req: Request, res: Response) => {
  const { subscription, notifyHour: rawHour, timezone: rawTimezone } = req.body || {};
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;

  if (!isAcceptablePushEndpoint(endpoint)) {
    return res.status(400).json({ error: 'A valid https push subscription endpoint is required' });
  }
  if (!isValidKey(p256dh) || !isValidKey(auth)) {
    return res.status(400).json({ error: 'Valid push subscription keys (p256dh and auth) are required' });
  }

  let notifyHour = DEFAULT_NOTIFY_HOUR;
  if (rawHour !== undefined && rawHour !== null && rawHour !== '') {
    const parsed = intInRange(rawHour, 0, 23);
    if (parsed === null) {
      return res.status(400).json({ error: 'notifyHour must be an integer between 0 and 23' });
    }
    notifyHour = parsed;
  }

  let timezone = DEFAULT_TIMEZONE;
  if (rawTimezone !== undefined && rawTimezone !== null && rawTimezone !== '') {
    if (!isValidTimezone(rawTimezone)) {
      return res.status(400).json({ error: 'timezone must be a valid IANA timezone name' });
    }
    timezone = rawTimezone;
  }

  try {
    const result = await pool.query(
      `INSERT INTO push_subscriptions (household_id, user_id, endpoint, p256dh, auth, notify_hour, timezone, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
       ON CONFLICT (endpoint) DO UPDATE SET
         household_id = EXCLUDED.household_id,
         user_id = EXCLUDED.user_id,
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         notify_hour = EXCLUDED.notify_hour,
         timezone = EXCLUDED.timezone,
         enabled = TRUE
       RETURNING notify_hour, timezone`,
      [req.householdId, req.userId, endpoint, p256dh.trim(), auth.trim(), notifyHour, timezone]
    );
    const row = result.rows[0];
    res.status(201).json({
      subscribed: true,
      notifyHour: Number(row.notify_hour),
      timezone: String(row.timezone),
    });
  } catch (error) {
    console.error('Error saving push subscription:', error);
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

// Update digest schedule or enabled flag across all of this user's devices.
router.patch('/preferences', async (req: Request, res: Response) => {
  const { notifyHour: rawHour, timezone: rawTimezone, enabled: rawEnabled } = req.body || {};

  let notifyHour: number | null = null;
  if (rawHour !== undefined) {
    notifyHour = intInRange(rawHour, 0, 23);
    if (notifyHour === null) {
      return res.status(400).json({ error: 'notifyHour must be an integer between 0 and 23' });
    }
  }

  let timezone: string | null = null;
  if (rawTimezone !== undefined) {
    if (!isValidTimezone(rawTimezone)) {
      return res.status(400).json({ error: 'timezone must be a valid IANA timezone name' });
    }
    timezone = rawTimezone;
  }

  let enabled: boolean | null = null;
  if (rawEnabled !== undefined) {
    if (typeof rawEnabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean' });
    }
    enabled = rawEnabled;
  }

  if (notifyHour === null && timezone === null && enabled === null) {
    return res.status(400).json({ error: 'Provide notifyHour, timezone, or enabled to update' });
  }

  try {
    const result = await pool.query(
      `UPDATE push_subscriptions
       SET notify_hour = COALESCE($3, notify_hour),
           timezone = COALESCE($4, timezone),
           enabled = COALESCE($5, enabled)
       WHERE user_id = $1 AND household_id = $2
       RETURNING notify_hour, timezone, enabled`,
      [req.userId, req.householdId, notifyHour, timezone, enabled]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'No push subscriptions found for this account' });
    }
    const row = result.rows[0];
    res.json({
      notifyHour: Number(row.notify_hour),
      timezone: String(row.timezone),
      enabled: Boolean(row.enabled),
    });
  } catch (error) {
    console.error('Error updating push preferences:', error);
    res.status(500).json({ error: 'Failed to update push preferences' });
  }
});

// Remove one subscription endpoint (if provided) or all of this user's subscriptions.
router.delete('/subscribe', async (req: Request, res: Response) => {
  const endpoint =
    typeof req.body?.endpoint === 'string' && req.body.endpoint
      ? req.body.endpoint
      : typeof req.query.endpoint === 'string' && req.query.endpoint
        ? req.query.endpoint
        : null;

  try {
    if (endpoint) {
      await pool.query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND household_id = $2 AND endpoint = $3',
        [req.userId, req.householdId, endpoint]
      );
    } else {
      await pool.query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND household_id = $2',
        [req.userId, req.householdId]
      );
    }
    res.json({ subscribed: false });
  } catch (error) {
    console.error('Error removing push subscription:', error);
    res.status(500).json({ error: 'Failed to remove push subscription' });
  }
});

// Send a quick confirmation notification to each of the user's enabled devices.
router.post('/test', async (req: Request, res: Response) => {
  try {
    const subs = (await pool.query<PushTarget>(
      `SELECT id, endpoint, p256dh, auth
       FROM push_subscriptions
       WHERE user_id = $1 AND household_id = $2 AND enabled = TRUE
       ORDER BY id`,
      [req.userId, req.householdId]
    )).rows;

    let sent = 0;
    for (const sub of subs) {
      const outcome = await sendPushNotification(sub, {
        title: 'Simmer',
        body: 'Simmer alerts are working',
        url: '/',
        tag: 'simmer-test',
      });
      if (outcome === 'sent') sent++;
    }
    res.json({ sent });
  } catch (error) {
    console.error('Error sending test push notification:', error);
    res.status(500).json({ error: 'Failed to send test push notification' });
  }
});

export default router;
