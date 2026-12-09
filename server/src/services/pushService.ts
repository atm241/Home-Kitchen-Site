// Web Push delivery.
//
// The VAPID key pair identifies this server to the browsers' push services.
// Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY to pin one; otherwise a pair is
// generated on first use and kept in push_vapid_keys, so subscriptions keep
// working across restarts. (Changing the key pair invalidates every
// existing subscription.)
import https from 'https';
import net from 'net';
import * as webpush from 'web-push';
import pool from '../config/database';
import { assertSafeUrl, isBlockedHostname, pinnedLookup } from '../utils/safeFetch';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const subject = () => process.env.VAPID_SUBJECT || 'mailto:simmer@localhost';

let storedKeys: Promise<{ publicKey: string; privateKey: string }> | null = null;

async function loadStoredKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const generated = webpush.generateVAPIDKeys();
  // Two processes booting at once may both generate a pair; the first insert
  // wins and both read back the same row.
  await pool.query(
    `INSERT INTO push_vapid_keys (id, public_key, private_key) VALUES (1, $1, $2)
     ON CONFLICT (id) DO NOTHING`,
    [generated.publicKey, generated.privateKey]
  );
  const row = (await pool.query('SELECT public_key, private_key FROM push_vapid_keys WHERE id = 1')).rows[0];
  return { publicKey: row.public_key, privateKey: row.private_key };
}

export async function getVapidKeys(): Promise<VapidKeys> {
  const envPublic = process.env.VAPID_PUBLIC_KEY;
  const envPrivate = process.env.VAPID_PRIVATE_KEY;
  if (envPublic && envPrivate) return { publicKey: envPublic, privateKey: envPrivate, subject: subject() };

  if (!storedKeys) {
    storedKeys = loadStoredKeys();
    storedKeys.catch(() => { storedKeys = null; }); // retry next time after a DB error
  }
  return { ...(await storedKeys), subject: subject() };
}

/**
 * A subscription endpoint the server is willing to POST to: https on a
 * public host name. Push services never hand out IP literals or local
 * names, so refusing them up front keeps the endpoint from being used to
 * reach the server's own network.
 */
export function isAcceptablePushEndpoint(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return Boolean(host) && host.includes('.') && !net.isIP(host) && !isBlockedHostname(host);
}

export interface PushTarget {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

/** Delivers one encrypted message. Tests pass a stub; errors carry `statusCode`. */
export type PushSender = (
  subscription: webpush.PushSubscription,
  payload: string,
  options: { TTL: number; urgency: webpush.Urgency; topic?: string }
) => Promise<unknown>;

/**
 * The real sender. The endpoint's host is resolved and checked again here
 * (DNS can change after subscribing), and the connection is pinned to the
 * checked addresses.
 */
export const webPushSender: PushSender = async (subscription, payload, options) => {
  const { addresses } = await assertSafeUrl(subscription.endpoint);
  const vapid = await getVapidKeys();
  return webpush.sendNotification(subscription, payload, {
    ...options,
    vapidDetails: vapid,
    timeout: 10_000,
    agent: new https.Agent({ lookup: pinnedLookup(addresses) }),
  });
};

export type PushResult = 'sent' | 'gone' | 'failed';

/**
 * Send one notification. A 404/410 from the push service means the browser
 * dropped the subscription, so its row is deleted.
 */
export async function sendPushNotification(
  sub: PushTarget,
  payload: PushPayload,
  sender: PushSender = webPushSender
): Promise<PushResult> {
  try {
    await sender(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      // A digest is stale by tomorrow; the tag lets a newer one replace it.
      { TTL: 12 * 60 * 60, urgency: 'normal', topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined }
    );
    return 'sent';
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
      return 'gone';
    }
    console.warn(`Push to subscription ${sub.id} failed:`, (error as Error).message);
    return 'failed';
  }
}
