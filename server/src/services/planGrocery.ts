import type { PoolClient } from 'pg';
import { pantryKey, pantryMatcher, PantryRow } from './pantryMatch';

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

const UNIT_ALIASES: Record<string, string> = {
  cups: 'cup', c: 'cup',
  tablespoon: 'tbsp', tablespoons: 'tbsp', tbs: 'tbsp', tbsps: 'tbsp',
  teaspoon: 'tsp', teaspoons: 'tsp', tsps: 'tsp',
  ounce: 'oz', ounces: 'oz', pound: 'lb', pounds: 'lb', lbs: 'lb',
  gram: 'g', grams: 'g', kilogram: 'kg', kilograms: 'kg',
  cloves: 'clove', cans: 'can', pinches: 'pinch', slices: 'slice', sprigs: 'sprig', stalks: 'stalk',
  units: 'unit', count: 'unit', whole: 'unit', each: 'unit', piece: 'unit', pieces: 'unit',
  breast: 'unit', breasts: 'unit', item: 'unit', items: 'unit', '': 'unit',
};

const normalizeUnit = (unit: string | null | undefined) => {
  const key = String(unit || '').toLowerCase().trim().replace(/\.$/, '');
  return UNIT_ALIASES[key] ?? key;
};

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
    `SELECT p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple
     FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
     WHERE p.household_id = $1
     UNION ALL
     SELECT f.ingredient_id, i.name, f.quantity, f.unit, false AS is_staple
     FROM freezer_items f JOIN ingredients i ON i.id = f.ingredient_id
     WHERE f.household_id = $1`,
    [householdId]
  );
  const combinedStock = new Map<string, PantryRow>();
  for (const row of pantry.rows) {
    const key = `${pantryKey(row.name)}|${normalizeUnit(row.unit)}`;
    const existing = combinedStock.get(key);
    if (existing) {
      existing.quantity = (Number(existing.quantity) || 0) + (Number(row.quantity) || 0);
      existing.is_staple = existing.is_staple || row.is_staple;
    } else {
      combinedStock.set(key, { ...row, quantity: Number(row.quantity) || 0 });
    }
  }
  const findInPantry = pantryMatcher(Array.from(combinedStock.values()));
  const pantryLeft = new Map<number, number>();

  const list = await client.query(
    `SELECT ingredient_id, quantity, unit
     FROM grocery_list
     WHERE household_id = $1 AND week_start_date = $2`,
    [householdId, weekStartDate]
  );
  const existingItems = list.rows;
  let added = 0;

  for (const item of needed.values()) {
    let neededQuantity = item.quantity;
    const pantryItem = findInPantry(item.ingredientId, item.name);

    if (pantryItem?.is_staple) continue;
    const onHand = pantryItem
      ? pantryLeft.get(pantryItem.ingredient_id) ?? (Number(pantryItem.quantity) || 0)
      : 0;
    if (pantryItem && onHand > 0) {
      if (normalizeUnit(pantryItem.unit) !== item.unit) continue;
      neededQuantity = Math.max(0, neededQuantity - onHand);
      pantryLeft.set(pantryItem.ingredient_id, Math.max(0, onHand - item.quantity));
    }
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
