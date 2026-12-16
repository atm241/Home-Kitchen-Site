// The household's own price ledger: what it actually paid, line by line,
// read off scanned receipts. It answers "what did eggs cost last time, and
// where were they cheapest?" and prices the grocery list at stores the
// Kroger API doesn't cover.
//
// Rows are keyed by pantryKey(name), so "Large Eggs" on one receipt and
// "eggs" on another land on the same ingredient.
import type { PoolClient } from 'pg';
import pool from '../config/database';
import { pantryKey } from './pantryMatch';

/** How far back "best price" looks, so a years-old sale doesn't set the bar. */
const BEST_PRICE_WINDOW_DAYS = 180;
const OBSERVATIONS_PER_ITEM = 5;

export interface PriceObservation {
  ingredient_id?: number | null;
  name: string;
  store_name: string;
  /** What the line cost in total. */
  price: number;
  quantity?: number | null;
  unit?: string | null;
  package_size?: string | null;
  /** YYYY-MM-DD; today when left out. */
  observed_on?: string | null;
  receipt_id?: number | null;
}

/** Save priced receipt lines. Runs on the caller's client so it joins their transaction. */
export async function recordPriceObservations(
  client: PoolClient,
  householdId: number,
  observations: PriceObservation[]
): Promise<number> {
  const rows = observations.filter((o) => o.name.trim() && Number.isFinite(o.price) && o.price >= 0);
  if (rows.length === 0) return 0;

  const col = <T>(pick: (o: PriceObservation) => T) => rows.map(pick);
  const result = await client.query(
    `INSERT INTO ingredient_price_history
       (household_id, ingredient_id, ingredient_name, ingredient_key, store_name, price,
        quantity, unit, unit_price, package_size, observed_on, receipt_id)
     SELECT $1, t.ingredient_id, t.name, t.key, t.store, t.price, t.quantity, t.unit,
            t.unit_price, t.package_size, COALESCE(t.observed_on, CURRENT_DATE), t.receipt_id
     FROM unnest($2::int[], $3::varchar[], $4::varchar[], $5::varchar[], $6::numeric[],
                 $7::numeric[], $8::varchar[], $9::numeric[], $10::varchar[], $11::date[], $12::int[])
       AS t(ingredient_id, name, key, store, price, quantity, unit, unit_price, package_size, observed_on, receipt_id)`,
    [
      householdId,
      col((o) => o.ingredient_id ?? null),
      col((o) => o.name.trim().slice(0, 255)),
      col((o) => (pantryKey(o.name) || o.name.trim().toLowerCase()).slice(0, 255)),
      col((o) => o.store_name.trim().slice(0, 100) || 'Receipt'),
      col((o) => Math.round(o.price * 100) / 100),
      col((o) => (o.quantity != null && Number.isFinite(o.quantity) ? o.quantity : null)),
      col((o) => o.unit?.trim().slice(0, 50) || null),
      col((o) => (o.quantity != null && o.quantity > 0 ? Math.round((o.price / o.quantity) * 10000) / 10000 : null)),
      col((o) => o.package_size?.trim().slice(0, 100) || null),
      col((o) => o.observed_on || null),
      col((o) => o.receipt_id ?? null),
    ]
  );
  return result.rowCount ?? 0;
}

export interface PriceSummary {
  ingredient_key: string;
  ingredient_name: string;
  latest_price: number;
  latest_store: string;
  latest_on: string;
  /** Lowest price paid in the last BEST_PRICE_WINDOW_DAYS (the latest when nothing is that recent). */
  best_price: number;
  best_store: string;
  observations: Array<{
    store_name: string;
    price: number;
    unit: string | null;
    package_size: string | null;
    observed_on: string;
  }>;
}

/** Escape LIKE wildcards so a search for "100%" means the text "100%". */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Per-ingredient latest and best prices, with the most recent observations. */
export async function getHouseholdPriceSummary(householdId: number, ingredientFilter?: string): Promise<PriceSummary[]> {
  const filter = ingredientFilter?.trim().slice(0, 100);
  const params: unknown[] = [householdId, BEST_PRICE_WINDOW_DAYS];
  let where = 'household_id = $1';
  if (filter) {
    params.push(likePattern(filter.toLowerCase()));
    where += ' AND (LOWER(ingredient_name) LIKE $3 OR ingredient_key LIKE $3)';
  }
  const result = await pool.query(
    `SELECT ingredient_key, ingredient_name, store_name, price, unit, package_size,
            to_char(observed_on, 'YYYY-MM-DD') AS observed_on,
            observed_on >= CURRENT_DATE - $2::int AS recent
     FROM ingredient_price_history
     WHERE ${where}
     ORDER BY ingredient_key, observed_on DESC, id DESC`,
    params
  );

  const byKey = new Map<string, PriceSummary>();
  // Rows arrive newest first within each key, so the first row is the latest.
  for (const row of result.rows) {
    const price = Number(row.price);
    let summary = byKey.get(row.ingredient_key);
    if (!summary) {
      summary = {
        ingredient_key: row.ingredient_key,
        ingredient_name: row.ingredient_name,
        latest_price: price,
        latest_store: row.store_name,
        latest_on: row.observed_on,
        best_price: price,
        best_store: row.store_name,
        observations: [],
      };
      byKey.set(row.ingredient_key, summary);
    } else if (row.recent && price < summary.best_price) {
      // Strictly lower, so a tie keeps the more recent store.
      summary.best_price = price;
      summary.best_store = row.store_name;
    }
    if (summary.observations.length < OBSERVATIONS_PER_ITEM) {
      summary.observations.push({
        store_name: row.store_name,
        price,
        unit: row.unit,
        package_size: row.package_size,
        observed_on: row.observed_on,
      });
    }
  }
  return Array.from(byKey.values()).sort((a, b) => a.ingredient_name.localeCompare(b.ingredient_name));
}

export interface LedgerPrice {
  price: number;
  store_name: string;
  observed_on: string;
  package_size: string | null;
}

/** The last price paid for each ingredient, keyed by pantryKey(name). */
export async function getLatestLedgerPrices(householdId: number): Promise<Map<string, LedgerPrice>> {
  const result = await pool.query(
    `SELECT DISTINCT ON (ingredient_key)
            ingredient_key, price, store_name, to_char(observed_on, 'YYYY-MM-DD') AS observed_on, package_size
     FROM ingredient_price_history
     WHERE household_id = $1
     ORDER BY ingredient_key, observed_on DESC, id DESC`,
    [householdId]
  );
  return new Map(result.rows.map((row) => [row.ingredient_key, {
    price: Number(row.price),
    store_name: row.store_name,
    observed_on: row.observed_on,
    package_size: row.package_size,
  }]));
}
