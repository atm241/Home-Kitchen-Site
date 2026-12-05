// Taking what a cook used out of the pantry.
//
// planCookDeduction suggests amounts (converted into the pantry's units where
// that can be done without knowing the food), the cook reviews them, and
// applyCookDeductions takes them out in the same transaction that logs the
// cook, recording a 'used' event per item. restoreCook undoes all of it.
import type { Pool, PoolClient } from 'pg';
import { pantryMatcher } from './pantryMatch';
import { convertQuantity } from './units';
import { recordEvent, round2 } from './kitchenEvents';

type Db = Pool | PoolClient;

interface PantryStock {
  id: number;
  ingredient_id: number;
  name: string;
  quantity: string | null;
  unit: string | null;
  is_staple: boolean;
  expiration_date: string | null;
  is_frozen: boolean;
  frozen_on: string | null;
  thaw_lead_days: number;
}

const PANTRY_STOCK_SQL = `
  SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple,
         to_char(p.expiration_date, 'YYYY-MM-DD') AS expiration_date, p.is_frozen,
         to_char(p.frozen_on, 'YYYY-MM-DD') AS frozen_on, p.thaw_lead_days
  FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
  WHERE p.household_id = $1`;

export interface DeductionSuggestion {
  pantry_id: number;
  name: string;
  /** What the recipe calls for, as written: "1 cup rice + 2 tbsp rice". */
  recipe_amount: string;
  have: number | null;
  unit: string | null;
  /** In the pantry's unit, capped at what's on hand; null when it can't be worked out. */
  suggested: number | null;
  is_staple: boolean;
  /** Whether the review dialog starts with this item ticked. */
  include: boolean;
}

/** Suggested pantry deductions for cooking `servingsCooked` servings of a recipe. */
export async function planCookDeduction(
  db: Db, householdId: number, recipeId: number, servingsCooked: number
): Promise<DeductionSuggestion[] | null> {
  const recipe = await db.query('SELECT servings FROM recipes WHERE id = $1 AND household_id = $2', [recipeId, householdId]);
  if (recipe.rows.length === 0) return null;
  const scale = servingsCooked / (Number(recipe.rows[0].servings) || 1);

  const lines = (await db.query(
    `SELECT ri.ingredient_id, i.name, ri.quantity, ri.unit
     FROM recipe_ingredients ri JOIN ingredients i ON i.id = ri.ingredient_id
     WHERE ri.recipe_id = $1 ORDER BY ri.id`,
    [recipeId]
  )).rows;
  const findInPantry = pantryMatcher((await db.query(PANTRY_STOCK_SQL, [householdId])).rows as PantryStock[]);

  // Several recipe lines can draw on one pantry item ("2 cloves garlic" in the
  // sauce, "1 clove garlic" on top), so needs are summed per pantry row.
  const byPantry = new Map<number, { row: PantryStock; amounts: string[]; need: number | null }>();
  for (const line of lines) {
    const qty = Number(line.quantity);
    if (!line.quantity || !Number.isFinite(qty) || qty <= 0) continue; // "salt, to taste"
    const row = findInPantry(line.ingredient_id, line.name);
    if (!row) continue;
    const used = qty * scale;
    const converted = convertQuantity(used, line.unit, row.unit);
    const entry = byPantry.get(row.id) ?? { row, amounts: [], need: 0 };
    entry.amounts.push(`${round2(used)}${line.unit ? ` ${line.unit}` : ''} ${line.name}`.trim());
    entry.need = entry.need === null || converted === null ? null : entry.need + converted;
    byPantry.set(row.id, entry);
  }

  return [...byPantry.values()].map(({ row, amounts, need }) => {
    const have = row.quantity === null ? null : Number(row.quantity);
    const suggested = need === null || have === null ? null : round2(Math.min(need, have));
    return {
      pantry_id: row.id,
      name: row.name,
      recipe_amount: amounts.join(' + '),
      have,
      unit: row.unit,
      suggested,
      is_staple: row.is_staple,
      // Staples (oil, spices) aren't counted closely, and an amount that
      // couldn't be converted is for the cook to fill in.
      include: !row.is_staple && suggested !== null && suggested > 0,
    };
  });
}

export interface Deduction {
  pantry_id: number;
  quantity: number;
}

export interface AppliedDeduction {
  pantry_id: number;
  name: string;
  used: number;
  unit: string | null;
  remaining: number;
}

/** Validates the deductions in a request body. Returns null if any is malformed. */
export function parseDeductions(raw: unknown): Deduction[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 200) return null;
  const merged = new Map<number, number>();
  for (const d of raw) {
    const id = Number(d?.pantry_id);
    const qty = Number(d?.quantity);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return null;
    if (!Number.isFinite(qty) || qty < 0 || qty > 99999) return null;
    if (qty > 0) merged.set(id, (merged.get(id) ?? 0) + qty);
  }
  return [...merged].map(([pantry_id, quantity]) => ({ pantry_id, quantity }));
}

/**
 * Takes the amounts out of the pantry. Runs inside the caller's transaction.
 * An item that runs out is removed, and its row is kept in the event so
 * restoreCook can put it back as it was.
 */
export async function applyCookDeductions(
  client: PoolClient,
  ctx: { householdId: number; userId?: number; recipeId: number | null; cookHistoryId: number },
  deductions: Deduction[]
): Promise<AppliedDeduction[]> {
  if (deductions.length === 0) return [];
  const rows = (await client.query(
    `${PANTRY_STOCK_SQL} AND p.id = ANY($2::int[]) ORDER BY p.id FOR UPDATE OF p`,
    [ctx.householdId, deductions.map(d => d.pantry_id)]
  )).rows as PantryStock[];
  const byId = new Map(rows.map(r => [r.id, r]));

  const applied: AppliedDeduction[] = [];
  for (const d of deductions) {
    const row = byId.get(d.pantry_id);
    // Another household's item, one removed meanwhile, or one with no amount.
    if (!row || row.quantity === null) continue;
    const have = Number(row.quantity);
    const used = round2(Math.min(d.quantity, have));
    if (used <= 0) continue;
    const remaining = round2(have - used);

    if (remaining <= 0) {
      await client.query('DELETE FROM pantry WHERE id = $1', [row.id]);
    } else {
      await client.query('UPDATE pantry SET quantity = $1, last_updated = CURRENT_TIMESTAMP WHERE id = $2', [remaining, row.id]);
    }
    await recordEvent(client, {
      householdId: ctx.householdId,
      userId: ctx.userId,
      kind: 'used',
      ingredientId: row.ingredient_id,
      itemName: row.name,
      quantity: used,
      unit: row.unit,
      recipeId: ctx.recipeId,
      cookHistoryId: ctx.cookHistoryId,
      details: remaining <= 0 ? { removed: snapshot(row) } : null,
    });
    applied.push({ pantry_id: row.id, name: row.name, used, unit: row.unit, remaining: Math.max(remaining, 0) });
  }
  return applied;
}

function snapshot(row: PantryStock) {
  return {
    quantity: Number(row.quantity), unit: row.unit, expiration_date: row.expiration_date,
    is_staple: row.is_staple, is_frozen: row.is_frozen, frozen_on: row.frozen_on,
    thaw_lead_days: row.thaw_lead_days,
  };
}

/**
 * Puts back everything a logged cook took out of the pantry and forgets its
 * 'used' events. Runs inside the caller's transaction. Returns how many items
 * were restored.
 */
export async function restoreCook(client: PoolClient, householdId: number, cookHistoryId: number): Promise<number> {
  const events = (await client.query(
    `SELECT id, ingredient_id, quantity, unit, details FROM kitchen_events
     WHERE household_id = $1 AND cook_history_id = $2 AND kind = 'used' ORDER BY id`,
    [householdId, cookHistoryId]
  )).rows;

  let restored = 0;
  for (const ev of events) {
    if (ev.ingredient_id === null || ev.quantity === null) continue; // the ingredient was deleted since
    const used = Number(ev.quantity);
    const current = (await client.query(
      'SELECT id, quantity, unit FROM pantry WHERE household_id = $1 AND ingredient_id = $2 FOR UPDATE',
      [householdId, ev.ingredient_id]
    )).rows[0];

    if (current) {
      const back = convertQuantity(used, ev.unit, current.unit);
      if (back === null) continue; // the item has been re-entered in a different unit; leave it alone
      await client.query(
        'UPDATE pantry SET quantity = COALESCE(quantity, 0) + $1, last_updated = CURRENT_TIMESTAMP WHERE id = $2',
        [round2(back), current.id]
      );
    } else {
      const was = ev.details?.removed;
      await client.query(
        `INSERT INTO pantry (household_id, ingredient_id, quantity, unit, expiration_date, is_staple,
                             is_frozen, frozen_on, thaw_lead_days, last_updated)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)`,
        [
          householdId, ev.ingredient_id, was ? was.quantity : used, ev.unit,
          was?.expiration_date ?? null, was?.is_staple ?? false, was?.is_frozen ?? false,
          was?.is_frozen ? was.frozen_on : null, was?.thaw_lead_days ?? 1,
        ]
      );
    }
    restored++;
  }
  await client.query(
    `DELETE FROM kitchen_events WHERE household_id = $1 AND cook_history_id = $2 AND kind = 'used'`,
    [householdId, cookHistoryId]
  );
  return restored;
}
