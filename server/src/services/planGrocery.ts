import type { PoolClient } from 'pg';
import { pantryMultiMatcher, PantryRow } from './pantryMatch';
import { convertQuantityForNames, normalizeUnit } from './unitConversion';

interface PlannedMeal {
  recipe_id: number;
  servings: number;
}

interface NeededIngredient {
  ingredientId: number;
  name: string;
  unit: string;
  quantity: number;
}

// Unit spelling lives with the conversion engine; re-exported for existing callers.
export { normalizeUnit };

/**
 * How much of `needed` (in `unit`) the matching pantry lots cover, drawing
 * the lots down in use order. `left` carries each lot's remaining quantity
 * (in the lot's own unit) across ingredients so two recipe lines can't both
 * claim the same stock. Returns the part still to buy.
 */
export function drawFromLots(
  lots: PantryRow[],
  needed: number,
  unit: string,
  names: string[],
  left: Map<number | string, number>
): number {
  let stillNeeded = needed;
  let unconvertibleStock = false;
  lots.forEach((lot, index) => {
    const lotKey = lot.id ?? `${lot.ingredient_id}:${index}`;
    const onHand = left.get(lotKey) ?? (Number(lot.quantity) || 0);
    if (onHand <= 0 || stillNeeded <= 0) return;
    const available = convertQuantityForNames(onHand, lot.unit, unit, [...names, lot.name]);
    if (available === null) {
      unconvertibleStock = true;
      return;
    }
    if (available <= 0) return;
    const used = Math.min(stillNeeded, available);
    stillNeeded -= used;
    left.set(lotKey, Math.max(0, onHand * (1 - used / available)));
  });
  // Stock in a unit that can't be compared ("1 bag" of something the recipe
  // wants in cups): having some is treated as having enough, as before.
  if (stillNeeded > 1e-9 && unconvertibleStock) return 0;
  return stillNeeded > 1e-9 ? stillNeeded : 0;
}

export async function syncPlanGroceryList(
  client: PoolClient,
  householdId: number,
  meals: PlannedMeal[],
  weekStartDate: string,
  { refreshGeneratedRows = true }: { refreshGeneratedRows?: boolean } = {}
): Promise<number> {
  if (refreshGeneratedRows) {
    await client.query(
      `DELETE FROM grocery_list
       WHERE household_id = $1 AND week_start_date = $2
         AND is_plan_generated = true AND is_purchased = false`,
      [householdId, weekStartDate]
    );
  }

  if (!meals.length) return 0;

  const recipeIds = Array.from(new Set(meals.map((meal) => meal.recipe_id)));
  const ingredients = await client.query(
    `SELECT ri.recipe_id, ri.ingredient_id, i.name, COALESCE(ri.quantity, 0) AS quantity,
            COALESCE(ri.unit, 'unit') AS unit, r.servings
     FROM recipe_ingredients ri
     JOIN recipes r ON r.id = ri.recipe_id
     JOIN ingredients i ON i.id = ri.ingredient_id
     WHERE ri.recipe_id = ANY($1) AND r.household_id = $2`,
    [recipeIds, householdId]
  );

  const needed = new Map<string, NeededIngredient>();
  for (const meal of meals) {
    for (const ingredient of ingredients.rows.filter((row) => row.recipe_id === meal.recipe_id)) {
      const unit = normalizeUnit(ingredient.unit);
      const key = `${ingredient.ingredient_id}|${unit}`;
      const item = needed.get(key) ?? {
        ingredientId: ingredient.ingredient_id,
        name: ingredient.name,
        unit,
        quantity: 0,
      };
      const servings = Math.max(1, Number(ingredient.servings) || 1);
      item.quantity += (Number(ingredient.quantity) || 0) * (meal.servings / servings);
      needed.set(key, item);
    }
  }

  const pantry = await client.query(
    `SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple,
            p.storage_location, p.expiration_date, p.is_frozen
     FROM pantry p
     JOIN ingredients i ON i.id = p.ingredient_id
     WHERE p.household_id = $1`,
    [householdId]
  );
  const findLots = pantryMultiMatcher<PantryRow>(pantry.rows);
  const lotLeft = new Map<number | string, number>();

  const list = await client.query(
    `SELECT ingredient_id, quantity, unit
     FROM grocery_list
     WHERE household_id = $1 AND week_start_date = $2`,
    [householdId, weekStartDate]
  );
  const existingItems = list.rows;
  let added = 0;

  for (const item of needed.values()) {
    const lots = findLots(item.ingredientId, item.name);
    if (lots.some((lot) => lot.is_staple)) continue;
    const neededQuantity = drawFromLots(lots, item.quantity, item.unit, [item.name], lotLeft);
    if (neededQuantity <= 0) continue;

    const alreadyListed = existingItems
      .filter((existing) =>
        Number(existing.ingredient_id) === item.ingredientId &&
        normalizeUnit(existing.unit) === item.unit
      )
      .reduce((sum, existing) => sum + (Number(existing.quantity) || 0), 0);
    const shortfall = Math.max(0, neededQuantity - alreadyListed);
    if (shortfall <= 0) continue;

    const price = await client.query(
      `SELECT price FROM grocery_prices
       WHERE ingredient_id = $1 AND store_name = 'Smiths' AND household_id = $2
       ORDER BY last_updated DESC
       LIMIT 1`,
      [item.ingredientId, householdId]
    );
    await client.query(
      `INSERT INTO grocery_list
         (household_id, ingredient_id, quantity, unit, estimated_price, week_start_date, is_plan_generated)
       VALUES ($1, $2, $3, $4, $5, $6, true)`,
      [householdId, item.ingredientId, shortfall, item.unit, price.rows[0]?.price || 0, weekStartDate]
    );
    existingItems.push({ ingredient_id: item.ingredientId, quantity: shortfall, unit: item.unit });
    added += 1;
  }

  return added;
}
