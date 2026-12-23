import { CookDeductionInput } from '../../services/api';
import { CookHistoryEntry, KitchenEvent, PantryItem } from '../../types';
import { storageLocationOf } from '../Pantry/pantryUtils';

/** A food on hand, with every lot of it a meal could come from, first to eat first. */
export interface Food {
  id: number;
  name: string;
  category: string;
  inFridge: boolean;
  lots: PantryItem[];
  /** The first lot's unit. Amounts are taken only from lots counted in it. */
  unit?: string;
  /** How much there is in that unit, or null when no amount is recorded. */
  total: number | null;
}

/** One food picked for the meal. Without a foodId, it's logged by name only. */
export interface Pick {
  name: string;
  foodId?: number;
  /** In the food's unit; null when there's no amount to take from. */
  amount: number | null;
  usedUp: boolean;
}

export interface RecentMeal {
  id: number;
  name: string;
  /** What it usually takes out of the pantry. */
  uses: Array<{ name: string; quantity: number; unit: string }>;
}

const round = (n: number) => Math.round(n * 100) / 100;
const sameUnit = (a?: string | null, b?: string | null) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// What one tap takes, sized for one person's small meal. Packs and jars go
// down a quarter at a time; anything not listed (count, slices, cans) by one.
const STEPS: Array<[RegExp, number]> = [
  [/^(lbs?|pounds?)$/, 0.25],
  [/^(oz|ounces?)$/, 2],
  [/^(g|grams?)$/, 50],
  [/^(kg|kilograms?)$/, 0.1],
  [/^(ml|milliliters?)$/, 100],
  [/^(l|liters?)$/, 0.25],
  [/^cups?$/, 0.5],
  [/^(packs?|packages?|pkgs?|bags?|box(es)?|jars?|bottles?|cartons?|containers?|tubs?|loa(f|ves)|blocks?|gal(lon)?s?|qts?|quarts?|pts?|pints?)$/, 0.25],
  [/^dozens?$/, 1 / 12],
];

export const stepFor = (unit?: string): number =>
  STEPS.find(([pattern]) => pattern.test((unit || '').trim().toLowerCase()))?.[1] ?? 1;

const isWhole = (unit?: string) => !unit || /^(units?|count|each)$/i.test(unit.trim());

/**
 * The next amount up or down. One whole thing may be a pack, so below 1 it
 * goes in quarters. Going down from the smallest amount returns 0.
 */
export const nextAmount = (food: Food, amount: number, direction: 1 | -1): number => {
  const step = isWhole(food.unit) && (direction > 0 ? amount < 1 : amount <= 1) ? 0.25 : stepFor(food.unit);
  const next = amount + direction * step;
  if (direction > 0) return Math.min(next, food.total ?? next);
  return amount <= step + 0.001 ? 0 : Math.max(next, isWhole(food.unit) ? 0.25 : step);
};

export const formatAmount = (amount: number, unit?: string): string => {
  if (/^dozens?$/i.test(unit || '')) return String(Math.round(amount * 12));
  const n = amount === 0.25 ? '¼' : amount === 0.5 ? '½' : amount === 0.75 ? '¾' : String(round(amount));
  return !unit || /^(count|unit|each)$/i.test(unit) ? n : `${n} ${unit}`;
};

/** The picked amount. Bare numbers say how many there are, so "1 of 1" can't pass for one slice. */
export const amountLabel = (food: Food, amount: number): string =>
  isWhole(food.unit) && food.total !== null
    ? `${formatAmount(amount, food.unit)} of ${formatAmount(food.total, food.unit)}`
    : formatAmount(amount, food.unit);

/**
 * Groups the pantry by food, keeping the API's eat-first order. Freezer lots
 * are backup stock, so they only count when there's nothing else.
 */
export const groupFoods = (pantry: PantryItem[]): Food[] => {
  const byId = new Map<number, PantryItem[]>();
  for (const lot of pantry) byId.set(lot.ingredient_id, [...(byId.get(lot.ingredient_id) || []), lot]);
  return Array.from(byId, ([id, all]) => {
    const thawed = all.filter((lot) => storageLocationOf(lot) !== 'freezer');
    const lots = thawed.length > 0 ? thawed : all;
    const { ingredient_name: name, category, unit } = lots[0];
    const amounts = lots.filter((lot) => lot.quantity != null && sameUnit(lot.unit, unit)).map((lot) => Number(lot.quantity));
    return {
      id, name, unit, lots,
      category: category || '',
      inFridge: storageLocationOf(lots[0]) === 'fridge',
      total: amounts.length > 0 ? round(amounts.reduce((sum, n) => sum + n, 0)) : null,
    };
  });
};

const SELDOM_LOGGED = /spice|seasoning|oil|vinegar|baking/i;

/** Foods used lately first, then the fridge; spices and oils last. */
export const sortForPicking = (foods: Food[], used: KitchenEvent[]): Food[] => {
  const uses = new Map<string, number>();
  for (const e of used) uses.set(e.item_name.toLowerCase(), (uses.get(e.item_name.toLowerCase()) || 0) + 1);
  const count = (food: Food) => uses.get(food.name.toLowerCase()) || 0;
  const rank = (food: Food) => (SELDOM_LOGGED.test(food.category) ? 2 : food.inFridge ? 0 : 1);
  return [...foods].sort((a, b) => count(b) - count(a) || rank(a) - rank(b));
};

const pickAmount = (food: Food, wanted: number): Pick =>
  ({ name: food.name, foodId: food.id, amount: food.total === null ? null : Math.min(wanted, food.total), usedUp: false });

/** Picks a food, starting at the last small meal's amount if there is one. Recipes feed more people, so they don't count. */
export const pickFood = (food: Food, used: KitchenEvent[]): Pick => {
  const last = used.find((e) => !e.recipe_id && same(e.item_name, food.name) && sameUnit(e.unit, food.unit) && Number(e.quantity) > 0);
  // A lone "1 count" may be one avocado; a lone "1 unit" is usually a pack off a receipt.
  const first = /^units?$/i.test(food.unit || '') && (food.total ?? 0) <= 1 ? 0.25 : stepFor(food.unit);
  return pickAmount(food, last ? Number(last.quantity) : first);
};

/** "Eggs, Bacon and toast" */
export const mealName = (names: string[]): string => {
  const joined = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return joined.charAt(0).toUpperCase() + joined.slice(1);
};

/** Spreads each pick over its lots, first to eat first. */
export const toDeductions = (picks: Pick[], foods: Food[]): CookDeductionInput[] =>
  picks.flatMap(({ foodId, amount, usedUp }): CookDeductionInput[] => {
    const food = foods.find((f) => f.id === foodId);
    if (!food) return [];
    if (usedUp) return food.lots.map((lot) => ({ pantry_id: lot.id, remove_lot: true }));
    const taken: CookDeductionInput[] = [];
    let left = amount || 0;
    for (const lot of food.lots) {
      if (lot.quantity == null || !sameUnit(lot.unit, food.unit)) continue;
      const take = round(Math.min(left, Number(lot.quantity)));
      if (take <= 0) continue;
      taken.push({ pantry_id: lot.id, deduct_quantity: take });
      left -= take;
    }
    return taken;
  });

/** What a logged cook really took out, from the food log: "2 Eggs, ¼ pack Bacon". */
export const describeTaken = (cookId: number, used: KitchenEvent[]): string => {
  const totals = new Map<string, { name: string; unit: string; quantity: number }>();
  for (const e of used.filter((event) => event.cook_history_id === cookId)) {
    const key = `${e.item_name}|${e.unit || ''}`.toLowerCase();
    const quantity = Number(e.quantity) + (totals.get(key)?.quantity || 0);
    totals.set(key, { name: e.item_name, unit: e.unit || '', quantity });
  }
  return Array.from(totals.values(), ({ name, unit, quantity }) => (quantity ? `${formatAmount(quantity, unit)} ${name}` : name)).join(', ');
};

/**
 * What a meal usually takes, from every time it was logged. The food log only
 * has what was actually taken, so one time that ran short or ran out mustn't
 * become the new normal: the commonest amount wins, and the larger on a tie.
 */
const usualUses = (events: KitchenEvent[]): RecentMeal['uses'] => {
  // Per food (in its latest unit), the amount each time, summed over lots.
  const foods = new Map<string, { name: string; unit: string; perCook: Map<number, number> }>();
  for (const e of events) {
    const key = e.item_name.toLowerCase();
    const food = foods.get(key) || { name: e.item_name, unit: e.unit || '', perCook: new Map<number, number>() };
    foods.set(key, food);
    if (!sameUnit(e.unit, food.unit) || e.cook_history_id === null) continue;
    food.perCook.set(e.cook_history_id, round((food.perCook.get(e.cook_history_id) || 0) + Number(e.quantity)));
  }
  return Array.from(foods.values(), ({ name, unit, perCook }) => {
    const amounts = Array.from(perCook.values());
    const times = (n: number) => amounts.filter((m) => m === n).length;
    return { name, unit, quantity: amounts.sort((a, b) => times(b) - times(a) || b - a)[0] || 0 };
  });
};

/** The latest different meals logged without a recipe. */
export const recentMeals = (history: CookHistoryEntry[], used: KitchenEvent[], max = 4): RecentMeal[] => {
  const meals = new Map<string, { id: number; name: string; cooks: Set<number> }>();
  for (const entry of history) {
    if (entry.recipe_id) continue;
    const key = entry.recipe_name.trim().toLowerCase();
    const meal = meals.get(key);
    if (meal) meal.cooks.add(entry.id);
    else meals.set(key, { id: entry.id, name: entry.recipe_name, cooks: new Set([entry.id]) });
  }
  return Array.from(meals.values()).slice(0, max).map(({ id, name, cooks }) => ({
    id, name, uses: usualUses(used.filter((e) => e.cook_history_id !== null && cooks.has(e.cook_history_id))),
  }));
};

/** What repeating a meal takes from the pantry as it is now. */
export const picksForRepeat = (meal: RecentMeal, foods: Food[]): Pick[] =>
  meal.uses.flatMap(({ name, quantity, unit }) => {
    const food = foods.find((f) => same(f.name, name));
    if (!food) return [];
    return [quantity > 0 && sameUnit(unit, food.unit) ? pickAmount(food, quantity) : pickFood(food, [])];
  });
