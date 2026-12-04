// Writing to the household's food log (the kitchen_events table). Every call
// takes the caller's client, so the event commits or rolls back together with
// the pantry change it describes.
import type { Pool, PoolClient } from 'pg';

export type KitchenEventKind = 'stocked' | 'used' | 'tossed';

export interface KitchenEvent {
  householdId: number;
  userId?: number | null;
  kind: KitchenEventKind;
  ingredientId?: number | null;
  itemName: string;
  quantity?: number | string | null;
  unit?: string | null;
  recipeId?: number | null;
  cookHistoryId?: number | null;
  details?: Record<string, unknown> | null;
}

export async function recordEvent(db: Pool | PoolClient, e: KitchenEvent): Promise<void> {
  const quantity = e.quantity === null || e.quantity === undefined || e.quantity === '' ? null : Number(e.quantity);
  await db.query(
    `INSERT INTO kitchen_events (household_id, user_id, kind, ingredient_id, item_name, quantity, unit,
                                 recipe_id, cook_history_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      e.householdId, e.userId ?? null, e.kind, e.ingredientId ?? null, e.itemName,
      Number.isFinite(quantity) ? quantity : null, e.unit || null,
      e.recipeId ?? null, e.cookHistoryId ?? null, e.details ? JSON.stringify(e.details) : null,
    ]
  );
}

/** Round to the pantry's two decimal places. */
export const round2 = (n: number) => Math.round(n * 100) / 100;
