// Thaw reminders: frozen pantry items that scheduled meals will use, each
// with the day to move it to the fridge (meal day minus the lot's
// thaw_lead_days). "Enough" is tracked across the whole range, so two meals
// drawing on the same 3 frozen chicken breasts can't both claim them.
//
// Shared by GET /api/pantry/thaw-reminders and the morning push digest.
import type { Pool, PoolClient } from 'pg';
import { pantryMultiMatcher, PantryRow } from './pantryMatch';
import { convertQuantityForNames, normalizeUnit } from './unitConversion';
import { shiftDate } from '../utils/validate';

interface FrozenStock extends PantryRow {
  id: number;
  thaw_lead_days: number;
  storage_location: string;
}

export interface ThawReminder {
  meal_id: number;
  recipe_id: number;
  recipe_name: string;
  meal_date: string;
  meal_type: string | null;
  thaw_date: string;
  pantry_id: number;
  ingredient_name: string;
  quantity_to_thaw: number | null;
  unit: string | null;
  quantity_on_hand: number | null;
  unit_on_hand: string | null;
  enough_in_freezer: boolean | null;
  thaw_lead_days: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Reminders for meals dated start..end (YYYY-MM-DD, inclusive), soonest thaw first. */
export async function thawReminders(
  db: Pool | PoolClient,
  householdId: number,
  start: string,
  end: string
): Promise<ThawReminder[]> {
  const [meals, stock] = await Promise.all([
    db.query(
      `SELECT sm.id AS meal_id, sm.recipe_id, to_char(sm.meal_date, 'YYYY-MM-DD') AS meal_date,
              sm.meal_type, sm.servings AS meal_servings, r.servings AS recipe_servings,
              r.name AS recipe_name, ri.ingredient_id, i.name AS ingredient_name,
              ri.quantity AS recipe_quantity, ri.unit AS recipe_unit
       FROM scheduled_meals sm
       JOIN recipes r ON r.id = sm.recipe_id AND r.household_id = sm.household_id
       JOIN recipe_ingredients ri ON ri.recipe_id = r.id
       JOIN ingredients i ON i.id = ri.ingredient_id
       WHERE sm.household_id = $1 AND sm.meal_date BETWEEN $2 AND $3
       ORDER BY sm.meal_date, sm.id`,
      [householdId, start, end]
    ),
    db.query(
      `SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple, p.thaw_lead_days,
              p.storage_location, p.expiration_date, p.is_frozen
       FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
       WHERE p.household_id = $1 AND p.is_frozen
         AND (p.is_staple OR COALESCE(p.quantity, 1) > 0)`,
      [householdId]
    ),
  ]);
  const findFrozenLots = pantryMultiMatcher<FrozenStock>(stock.rows);
  // The frozen lot a recipe line draws on: the first one whose amount can
  // be compared with the recipe's unit, else simply the first.
  const findFrozen = (ingredientId: number, name: string, unit: string | null) => {
    const lots = findFrozenLots(ingredientId, name);
    return lots.find((lot) =>
      lot.quantity !== null && convertQuantityForNames(1, unit, lot.unit, [name, lot.name]) !== null
    ) ?? lots[0];
  };

  type Reminder = ThawReminder;
  const reminders = new Map<string, Reminder>();
  // The recipe line each reminder came from, for unit conversion.
  const recipeNames = new Map<Reminder, string>();

  // Meals arrive in date order, so Map insertion order is date order too.
  for (const meal of meals.rows) {
    const frozen = findFrozen(Number(meal.ingredient_id), meal.ingredient_name, meal.recipe_unit);
    if (!frozen) continue;
    const mealDate = String(meal.meal_date);
    const required = meal.recipe_quantity === null
      ? null
      : Number(meal.recipe_quantity) *
        (Math.max(1, Number(meal.meal_servings) || 1) / Math.max(1, Number(meal.recipe_servings) || 1));
    const key = `${meal.meal_id}:${frozen.id}:${normalizeUnit(meal.recipe_unit)}`;
    const existing = reminders.get(key);
    const total = required === null || existing?.quantity_to_thaw === null
      ? null
      : (existing?.quantity_to_thaw ?? 0) + required;
    const reminder: Reminder = {
      meal_id: Number(meal.meal_id),
      recipe_id: Number(meal.recipe_id),
      recipe_name: meal.recipe_name,
      meal_date: mealDate,
      meal_type: meal.meal_type,
      thaw_date: shiftDate(mealDate, -Number(frozen.thaw_lead_days)),
      pantry_id: frozen.id,
      ingredient_name: frozen.name,
      quantity_to_thaw: total,
      unit: meal.recipe_unit,
      quantity_on_hand: frozen.quantity === null ? null : Number(frozen.quantity),
      unit_on_hand: frozen.unit,
      enough_in_freezer: null,
      thaw_lead_days: Number(frozen.thaw_lead_days),
    };
    reminders.set(key, reminder);
    recipeNames.set(reminder, meal.ingredient_name);
  }

  // Draw each frozen lot down meal by meal, in date order, in the lot's
  // own unit: 8 oz for dinner comes out of a 2 lb bag as 0.5 lb.
  const remaining = new Map<number, number>();
  for (const reminder of reminders.values()) {
    if (reminder.quantity_to_thaw !== null) {
      reminder.quantity_to_thaw = round2(reminder.quantity_to_thaw);
    }
    if (reminder.quantity_to_thaw === null || reminder.quantity_on_hand === null) continue;
    const needed = convertQuantityForNames(
      reminder.quantity_to_thaw, reminder.unit, reminder.unit_on_hand,
      [recipeNames.get(reminder), reminder.ingredient_name]
    );
    if (needed === null) continue;
    const left = (remaining.get(reminder.pantry_id) ?? reminder.quantity_on_hand) - needed;
    remaining.set(reminder.pantry_id, left);
    reminder.enough_in_freezer = left >= -0.001;
  }

  return Array.from(reminders.values()).sort((a, b) =>
    a.thaw_date.localeCompare(b.thaw_date) || a.meal_date.localeCompare(b.meal_date)
  );
}
