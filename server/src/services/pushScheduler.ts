// The daily push digest.
//
// Every 30 minutes, each enabled subscription whose local hour equals its
// notify_hour gets, at most once per local day each:
//   - a thaw reminder, if something frozen must move to the fridge today
//     for a meal in the coming week;
//   - a "use it up" alert for fresh pantry items and fridge leftovers that
//     expire today, tomorrow or the day after.
// push_sent_log records each item sent per local day, so the second run in
// the same hour (or a restart) never repeats an alert.
import pool from '../config/database';
import { shiftDate } from '../utils/validate';
import { thawReminders, ThawReminder } from './thawReminders';
import { PushPayload, PushSender, PushTarget, sendPushNotification } from './pushService';

const EVERY_MS = 30 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60 * 1000;
const THAW_LOOKAHEAD_DAYS = 7;
const EXPIRING_WITHIN_DAYS = 2;
const MAX_NAMES = 3;

interface SubscriptionRow extends PushTarget {
  household_id: number;
  notify_hour: number;
  timezone: string;
}

/** The hour (0–23) and date (YYYY-MM-DD) at `now` in `timeZone`, falling back to UTC. */
export function localClock(now: Date, timeZone: string): { hour: number; date: string } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = clockFormat(timeZone).formatToParts(now);
  } catch {
    parts = clockFormat('UTC').formatToParts(now);
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { hour: Number(get('hour')) % 24, date: `${get('year')}-${get('month')}-${get('day')}` };
}

const clockFormat = (timeZone: string) => new Intl.DateTimeFormat('en-CA', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

/** "A", "A and B", "A, B and C", "A, B, C and 2 more". */
function listNames(names: string[]): string {
  const unique = [...new Set(names)];
  if (unique.length <= 1) return unique[0] ?? '';
  if (unique.length <= MAX_NAMES) return `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
  return `${unique.slice(0, MAX_NAMES).join(', ')} and ${unique.length - MAX_NAMES} more`;
}

export function thawMessage(reminders: Pick<ThawReminder, 'ingredient_name' | 'recipe_name'>[]): PushPayload & { tag: string } {
  const items = listNames(reminders.map((r) => r.ingredient_name));
  const recipes = listNames(reminders.map((r) => r.recipe_name));
  return {
    title: 'Time to thaw for dinner',
    body: `Move ${items} from the freezer to the fridge for ${recipes}.`,
    url: '/plan',
    tag: 'thaw',
  };
}

interface ExpiringItem {
  key: string;
  name: string;
  days: number;
}

const whenPhrase = (days: number) => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`);

export function expiringMessage(items: Pick<ExpiringItem, 'name' | 'days'>[]): PushPayload {
  const byDay = new Map<number, string[]>();
  for (const item of [...items].sort((a, b) => a.days - b.days)) {
    byDay.set(item.days, [...(byDay.get(item.days) ?? []), item.name]);
  }
  const sentences = [...byDay].map(([days, names]) => {
    const unique = new Set(names).size;
    return `${listNames(names)} ${unique === 1 ? 'expires' : 'expire'} ${whenPhrase(days)}.`;
  });
  return { title: 'Use it up soon', body: sentences.join(' '), url: '/pantry', tag: 'expiring' };
}

async function expiringItems(householdId: number, today: string): Promise<ExpiringItem[]> {
  const last = shiftDate(today, EXPIRING_WITHIN_DAYS);
  const result = await pool.query(
    `SELECT 'pantry:' || p.id AS key, i.name, p.expiration_date - $2::date AS days
     FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
     WHERE p.household_id = $1 AND NOT p.is_frozen
       AND (p.is_staple OR COALESCE(p.quantity, 1) > 0)
       AND p.expiration_date BETWEEN $2::date AND $3::date
     UNION ALL
     SELECT 'leftover:' || l.id, l.name, l.expiration_date - $2::date
     FROM leftovers l
     WHERE l.household_id = $1 AND l.storage_location = 'fridge'
       AND l.expiration_date BETWEEN $2::date AND $3::date
     ORDER BY days, name`,
    [householdId, today, last]
  );
  return result.rows.map((r) => ({ key: r.key, name: r.name, days: Number(r.days) }));
}

/**
 * Record `keys` as sent today for this subscription; returns the ones that
 * weren't already. The rows commit before sending, so two overlapping runs
 * can't both claim an item.
 */
async function claim(subId: number, kind: string, today: string, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const result = await pool.query(
    `INSERT INTO push_sent_log (subscription_id, kind, ref_key, sent_on)
     SELECT $1, $2, k, $3::date FROM unnest($4::text[]) AS k
     ON CONFLICT DO NOTHING
     RETURNING ref_key`,
    [subId, kind, today, keys]
  );
  return new Set(result.rows.map((r) => r.ref_key as string));
}

/** Undo a claim whose send failed, so the next run in the hour retries it. */
async function unclaim(subId: number, kind: string, today: string, keys: Set<string>) {
  await pool.query(
    'DELETE FROM push_sent_log WHERE subscription_id = $1 AND kind = $2 AND sent_on = $3::date AND ref_key = ANY($4::text[])',
    [subId, kind, today, [...keys]]
  );
}

export interface DigestResult {
  /** Notifications delivered. */
  sent: number;
  /** Subscriptions with nothing to send now: not their hour, or nothing new. */
  skipped: number;
}

/** One pass over every enabled subscription. */
export async function runPushDigest(now = new Date(), sender?: PushSender): Promise<DigestResult> {
  const subs = (await pool.query<SubscriptionRow>(
    `SELECT id, household_id, endpoint, p256dh, auth, notify_hour, timezone
     FROM push_subscriptions WHERE enabled ORDER BY household_id, id`
  )).rows;

  const result: DigestResult = { sent: 0, skipped: 0 };
  // Subscriptions in one household and timezone see the same pantry: look it up once.
  const thawCache = new Map<string, Promise<ThawReminder[]>>();
  const expiringCache = new Map<string, Promise<ExpiringItem[]>>();

  for (const sub of subs) {
    const { hour, date: today } = localClock(now, sub.timezone);
    if (hour !== Number(sub.notify_hour)) {
      result.skipped++;
      continue;
    }
    const cacheKey = `${sub.household_id}:${today}`;
    if (!thawCache.has(cacheKey)) {
      thawCache.set(cacheKey, thawReminders(pool, sub.household_id, today, shiftDate(today, THAW_LOOKAHEAD_DAYS))
        .then((all) => all.filter((r) => r.thaw_date === today)));
      expiringCache.set(cacheKey, expiringItems(sub.household_id, today));
    }

    let sentAny = false;
    const thaw = await thawCache.get(cacheKey)!;
    const thawKey = (r: ThawReminder) => `${r.meal_id}:${r.pantry_id}`;
    const newThaw = await claim(sub.id, 'thaw', today, [...new Set(thaw.map(thawKey))]);
    if (newThaw.size) {
      const outcome = await sendPushNotification(sub, thawMessage(thaw.filter((r) => newThaw.has(thawKey(r)))), sender);
      if (outcome === 'gone') continue; // the row (and its log) is deleted
      if (outcome === 'sent') { result.sent++; sentAny = true; }
      else await unclaim(sub.id, 'thaw', today, newThaw);
    }

    const expiring = await expiringCache.get(cacheKey)!;
    const newExpiring = await claim(sub.id, 'expiring', today, expiring.map((i) => i.key));
    if (newExpiring.size) {
      const outcome = await sendPushNotification(sub, expiringMessage(expiring.filter((i) => newExpiring.has(i.key))), sender);
      if (outcome === 'gone') continue;
      if (outcome === 'sent') { result.sent++; sentAny = true; }
      else await unclaim(sub.id, 'expiring', today, newExpiring);
    }

    if (!sentAny) result.skipped++;
  }
  return result;
}

let running: Promise<void> | null = null;

function runInBackground() {
  if (running) return;
  running = runPushDigest()
    .then((r) => { if (r.sent) console.log(`Push digest: ${r.sent} sent`); })
    .catch((error) => console.warn('Push digest failed:', (error as Error).message))
    .finally(() => { running = null; });
}

/**
 * Check every 30 minutes, so every hour of the day gets at least one run.
 * Started from index.ts, never from createApp(), so tests don't run it.
 */
export function startPushScheduler(): void {
  if (process.env.NODE_ENV === 'test' || process.env.PUSH_SCHEDULER === 'off') return;
  setTimeout(runInBackground, FIRST_RUN_DELAY_MS).unref();
  setInterval(runInBackground, EVERY_MS).unref();
}
