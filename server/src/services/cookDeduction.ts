// The food log side of cooking: what a logged cook took out of the pantry,
// and putting it back when the cook is undone.
//
// The pantry holds lots (the same food can sit in the fridge and the freezer
// at once), so every 'used' event remembers which lot it came from, and a lot
// that ran out is kept in the event so Undo can put it back as it was.
import type { PoolClient } from 'pg';
import { recordEvent } from './kitchenEvents';

export interface CookContext {
  householdId: number;
  userId?: number;
  recipeId: number | null;
  cookHistoryId: number;
}

export interface LotDeduction {
  pantry_id: number;
  /** In the lot's own unit; null with remove_lot. */
  deduct_quantity: number | null;
  /** Use up the whole lot, whatever its amount. */
  remove_lot: boolean;
}

interface Lot {
  id: number;
  ingredient_id: number;
  name: string;
  quantity: string | null;
  unit: string | null;
  expiration_date: string | null;
  is_staple: boolean;
  is_frozen: boolean;
  frozen_on: string | null;
  thaw_lead_days: number;
  storage_location: string;
  lot_note: string | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Takes one deduction out of the pantry and logs it. Runs inside the caller's
 * transaction. Returns false for a lot that isn't this household's, is gone,
 * or had nothing to take.
 */
export async function takeFromLot(client: PoolClient, ctx: CookContext, deduction: LotDeduction): Promise<boolean> {
  const lot: Lot | undefined = (await client.query(
    `SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit,
            to_char(p.expiration_date, 'YYYY-MM-DD') AS expiration_date, p.is_staple, p.is_frozen,
            to_char(p.frozen_on, 'YYYY-MM-DD') AS frozen_on, p.thaw_lead_days, p.storage_location, p.lot_note
     FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
     WHERE p.id = $1 AND p.household_id = $2
     FOR UPDATE OF p`,
    [deduction.pantry_id, ctx.householdId]
  )).rows[0];
  if (!lot) return false;

  const have = lot.quantity === null ? null : Number(lot.quantity);
  let used: number | null;
  let removed: boolean;
  if (deduction.remove_lot) {
    used = have;
    removed = true;
  } else if (deduction.deduct_quantity !== null && deduction.deduct_quantity > 0 && have !== null) {
    used = round2(Math.min(deduction.deduct_quantity, have));
    removed = have - deduction.deduct_quantity <= 0.001;
  } else {
    return false;
  }

  if (removed) {
    await client.query('DELETE FROM pantry WHERE id = $1', [lot.id]);
  } else {
    await client.query(
      'UPDATE pantry SET quantity = $1, last_updated = CURRENT_TIMESTAMP WHERE id = $2',
      [round2(have! - used!), lot.id]
    );
  }

  await recordEvent(client, {
    householdId: ctx.householdId,
    userId: ctx.userId,
    kind: 'used',
    ingredientId: lot.ingredient_id,
    itemName: lot.name,
    quantity: used,
    unit: lot.unit,
    recipeId: ctx.recipeId,
    cookHistoryId: ctx.cookHistoryId,
    details: { pantry_id: lot.id, ...(removed ? { removed: snapshot(lot) } : {}) },
  });
  return true;
}

function snapshot(lot: Lot) {
  return {
    quantity: lot.quantity === null ? null : Number(lot.quantity),
    unit: lot.unit,
    expiration_date: lot.expiration_date,
    is_staple: lot.is_staple,
    is_frozen: lot.is_frozen,
    frozen_on: lot.frozen_on,
    thaw_lead_days: lot.thaw_lead_days,
    storage_location: lot.storage_location,
    lot_note: lot.lot_note,
  };
}

/**
 * Puts back everything a logged cook took out of the pantry, removes the
 * leftovers it put away, and forgets its 'used' events. Runs inside the
 * caller's transaction. Returns how many pantry lots were restored.
 */
export async function restoreCook(client: PoolClient, householdId: number, cookHistoryId: number): Promise<number> {
  const events = (await client.query(
    `SELECT ingredient_id, quantity, unit, details FROM kitchen_events
     WHERE household_id = $1 AND cook_history_id = $2 AND kind = 'used' ORDER BY id`,
    [householdId, cookHistoryId]
  )).rows;

  let restored = 0;
  for (const ev of events) {
    if (ev.ingredient_id === null) continue; // the ingredient was deleted since
    const lotId = ev.details?.pantry_id;
    const was = ev.details?.removed;

    if (!was) {
      // Part of the lot was used: add it back, if the lot is still there in the same unit.
      if (ev.quantity === null || !lotId) continue;
      const updated = await client.query(
        `UPDATE pantry SET quantity = COALESCE(quantity, 0) + $1, last_updated = CURRENT_TIMESTAMP
         WHERE id = $2 AND household_id = $3 AND unit IS NOT DISTINCT FROM $4`,
        [Number(ev.quantity), lotId, householdId, ev.unit]
      );
      if (updated.rowCount) restored++;
      continue;
    }

    // The lot ran out and was removed: put it back as it was.
    await client.query(
      `INSERT INTO pantry (household_id, ingredient_id, quantity, unit, expiration_date, is_staple,
                           is_frozen, frozen_on, thaw_lead_days, storage_location, lot_note, last_updated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)`,
      [
        householdId, ev.ingredient_id, was.quantity, was.unit, was.expiration_date, was.is_staple ?? false,
        was.is_frozen ?? false, was.is_frozen ? was.frozen_on : null, was.thaw_lead_days ?? 1,
        was.storage_location ?? 'pantry', was.lot_note ?? null,
      ]
    );
    restored++;
  }

  await client.query(
    `DELETE FROM kitchen_events WHERE household_id = $1 AND cook_history_id = $2 AND kind = 'used'`,
    [householdId, cookHistoryId]
  );
  await client.query(
    `DELETE FROM leftovers WHERE household_id = $1
       AND id = (SELECT leftover_id FROM cook_history WHERE id = $2 AND household_id = $1)`,
    [householdId, cookHistoryId]
  );
  return restored;
}
