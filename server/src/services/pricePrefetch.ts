// Background store-price lookups for every cookbook ingredient.
//
// Prices normally reach kroger_price_cache only when an item lands on a
// grocery list, so most cookbook ingredients never get one and the meal
// planner has to guess. This job walks each store that a household shops at,
// finds the cookbook ingredients whose cached price is missing or about to
// expire, and looks them up a few at a time, so planning has real prices.
//
// It is gentle with Kroger's API (10,000 product calls a day per app): at most
// MAX_LOOKUPS lookups per run, two at a time with a pause between, and the
// run stops as soon as Kroger rate-limits or rejects the credentials.
import pool from '../config/database';
import { CACHE_DAYS, KrogerError, krogerConfigured, krogerSearchTerm, lookupPrice, searchableTerm } from './krogerService';

/** Renew a found price this long before the planner would treat it as stale. */
const REFRESH_AFTER_DAYS = CACHE_DAYS - 1;
/** Kroger rarely starts carrying an item it didn't have, so misses wait longer. */
const RETRY_MISS_AFTER_DAYS = 14;
const EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60 * 1000;
const WORKERS = 2;
const PAUSE_MS = 250;
const MAX_CONSECUTIVE_FAILURES = 5;

const maxLookups = () => Number(process.env.PRICE_PREFETCH_MAX) || 300;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface StaleTerm {
  term: string;
  /** An ingredient name that cleans to term, for lookupPrice. */
  name: string;
}

/**
 * Search terms used by recipes of households shopping at this store that
 * need a lookup: never searched first, then the oldest.
 */
export async function termsToFetch(locationId: string): Promise<StaleTerm[]> {
  const names = await pool.query(
    `SELECT DISTINCT i.name FROM recipe_ingredients ri
     JOIN ingredients i ON i.id = ri.ingredient_id
     JOIN recipes r ON r.id = ri.recipe_id
     JOIN households h ON h.id = r.household_id
     WHERE h.kroger_location_id = $1`,
    [locationId]
  );
  const nameFor = new Map<string, string>();
  for (const { name } of names.rows) {
    const term = krogerSearchTerm(name);
    if (searchableTerm(term) && !nameFor.has(term)) nameFor.set(term, name);
  }
  const terms = [...nameFor.keys()];
  if (terms.length === 0) return [];

  const cached = await pool.query(
    `SELECT term, price IS NOT NULL AS found,
            EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - fetched_at)) / 86400 AS age_days
     FROM kroger_price_cache WHERE location_id = $1 AND term = ANY($2::text[])`,
    [locationId, terms]
  );
  const byTerm = new Map(cached.rows.map((r) => [r.term as string, { found: r.found as boolean, age: Number(r.age_days) }]));
  return terms
    .filter((t) => {
      const row = byTerm.get(t);
      if (!row) return true;
      return row.age >= (row.found ? REFRESH_AFTER_DAYS : RETRY_MISS_AFTER_DAYS);
    })
    .sort((a, b) => (byTerm.get(b)?.age ?? Infinity) - (byTerm.get(a)?.age ?? Infinity))
    .map((term) => ({ term, name: nameFor.get(term)! }));
}

export interface PrefetchResult {
  looked_up: number;
  found: number;
  failed: number;
  /** Terms still waiting for a later run because this one hit its limit or stopped. */
  remaining: number;
  /** Why the run ended early, if it did. */
  stopped?: string;
}

/** Look up stale prices for one store, at most `max` of them. */
export async function prefetchLocation(
  locationId: string,
  { max = maxLookups(), pauseMs = PAUSE_MS }: { max?: number; pauseMs?: number } = {}
): Promise<PrefetchResult> {
  const terms = await termsToFetch(locationId);
  const batch = terms.slice(0, max);
  const result: PrefetchResult = { looked_up: 0, found: 0, failed: 0, remaining: terms.length };
  let next = 0;
  let consecutiveFailures = 0;

  async function worker() {
    while (next < batch.length && !result.stopped) {
      const { name } = batch[next++];
      try {
        const match = await lookupPrice(locationId, name, { force: true });
        result.looked_up++;
        result.remaining--;
        if (match) result.found++;
        consecutiveFailures = 0;
      } catch (error) {
        result.failed++;
        consecutiveFailures++;
        // 503 means rate-limited, not configured or bad credentials: every
        // further call would fail the same way.
        if (error instanceof KrogerError && error.status === 503) result.stopped = error.message;
        else if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) result.stopped = (error as Error).message;
      }
      if (pauseMs) await sleep(pauseMs);
    }
  }
  await Promise.all(Array.from({ length: Math.min(WORKERS, batch.length) }, worker));
  return result;
}

let running: Promise<void> | null = null;

/** One pass over every store a household shops at. Overlapping calls share the pass. */
export function runPricePrefetch(): Promise<void> {
  if (!krogerConfigured()) return Promise.resolve();
  if (running) return running;
  running = (async () => {
    try {
      const stores = await pool.query(
        'SELECT DISTINCT kroger_location_id FROM households WHERE kroger_location_id IS NOT NULL'
      );
      for (const { kroger_location_id: locationId } of stores.rows) {
        const r = await prefetchLocation(locationId);
        if (r.looked_up || r.failed) {
          console.log(
            `Price prefetch ${locationId}: ${r.looked_up} looked up, ${r.found} found, ` +
            `${r.failed} failed, ${r.remaining} left${r.stopped ? ` (stopped: ${r.stopped})` : ''}`
          );
        }
        if (r.stopped) break; // the same problem would stop the next store too
      }
    } catch (error) {
      console.warn('Price prefetch failed:', (error as Error).message);
    } finally {
      running = null;
    }
  })();
  return running;
}

/**
 * Run soon after startup and then every few hours. Off in tests, without
 * Kroger credentials, or with PRICE_PREFETCH=off.
 */
export function startPricePrefetch(): void {
  if (process.env.NODE_ENV === 'test' || process.env.PRICE_PREFETCH === 'off' || !krogerConfigured()) return;
  setTimeout(() => void runPricePrefetch(), FIRST_RUN_DELAY_MS).unref();
  setInterval(() => void runPricePrefetch(), EVERY_MS).unref();
}

/** Start a pass in the background after a change worth pricing now (off in tests). */
export function triggerPricePrefetch(): void {
  if (process.env.NODE_ENV === 'test') return;
  void runPricePrefetch();
}
