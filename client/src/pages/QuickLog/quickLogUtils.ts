import { CookDeductionInput } from '../../services/api';
import { CookHistoryEntry, KitchenEvent, PantryItem } from '../../types';

/** One food picked for the meal. Without a lot, it's logged by name only. */
export interface Pick {
  name: string;
  lot?: PantryItem;
  /** In the lot's unit; null when the lot has no amount to take from. */
  amount: number | null;
  usedUp: boolean;
}

export interface RecentMeal {
  id: number;
  name: string;
  used: KitchenEvent[];
}

const round = (n: number) => Math.round(n * 100) / 100;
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
  [/^(packs?|packages?|pkgs?|bags?|box(es)?|jars?|bottles?|cartons?|containers?|tubs?|loa(f|ves)|blocks?|gallons?)$/, 0.25],
  [/^dozens?$/, 1 / 12],
];

export const stepFor = (unit?: string): number =>
  STEPS.find(([pattern]) => pattern.test((unit || '').trim().toLowerCase()))?.[1] ?? 1;

/** What's on hand in a lot, or null when no amount is recorded. */
export const onHand = (lot: PantryItem): number | null => (lot.quantity == null ? null : Number(lot.quantity));

export const formatAmount = (amount: number, unit?: string): string => {
  if (/^dozens?$/i.test(unit || '')) return String(Math.round(amount * 12));
  const n = amount === 0.25 ? '¼' : amount === 0.5 ? '½' : amount === 0.75 ? '¾' : String(round(amount));
  return !unit || /^(count|unit|each)$/i.test(unit) ? n : `${n} ${unit}`;
};

/** One entry per food, using the lot to eat first (the API sorts them that way). */
export const firstLots = (pantry: PantryItem[]): PantryItem[] => {
  const seen = new Set<number>();
  return pantry.filter((lot) => !seen.has(lot.ingredient_id) && seen.add(lot.ingredient_id));
};

const SELDOM_LOGGED = /spice|seasoning|oil|vinegar|baking/i;

/** Foods used lately first, then the fridge; spices and oils last. */
export const sortForPicking = (lots: PantryItem[], used: KitchenEvent[]): PantryItem[] => {
  const uses = new Map<string, number>();
  for (const e of used) uses.set(e.item_name.toLowerCase(), (uses.get(e.item_name.toLowerCase()) || 0) + 1);
  const rank = (lot: PantryItem) =>
    SELDOM_LOGGED.test(lot.category || '') ? 2 : lot.storage_location === 'fridge' ? 0 : 1;
  return [...lots].sort((a, b) =>
    (uses.get(b.ingredient_name.toLowerCase()) || 0) - (uses.get(a.ingredient_name.toLowerCase()) || 0) ||
    rank(a) - rank(b));
};

/** Picks a lot, starting at last time's amount if there is one, else one step. */
export const pickLot = (lot: PantryItem, used: KitchenEvent[]): Pick => {
  const have = onHand(lot);
  const last = used.find((e) => same(e.item_name, lot.ingredient_name) && (e.unit || '') === (lot.unit || '') && Number(e.quantity) > 0);
  const wanted = last ? Number(last.quantity) : stepFor(lot.unit);
  return { name: lot.ingredient_name, lot, amount: have === null ? null : Math.min(wanted, have), usedUp: false };
};

/** "Eggs, Bacon and toast" */
export const mealName = (names: string[]): string => {
  const joined = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return joined.charAt(0).toUpperCase() + joined.slice(1);
};

export const toDeductions = (picks: Pick[]): CookDeductionInput[] =>
  picks.flatMap(({ lot, amount, usedUp }): CookDeductionInput[] => {
    if (!lot) return [];
    if (usedUp) return [{ pantry_id: lot.id, remove_lot: true }];
    return amount ? [{ pantry_id: lot.id, deduct_quantity: round(amount) }] : [];
  });

/** The latest different meals logged without a recipe, with what each one used. */
export const recentMeals = (history: CookHistoryEntry[], used: KitchenEvent[], max = 4): RecentMeal[] => {
  const meals: RecentMeal[] = [];
  for (const entry of history) {
    if (entry.recipe_id || meals.some((m) => same(m.name, entry.recipe_name))) continue;
    meals.push({ id: entry.id, name: entry.recipe_name, used: used.filter((e) => e.cook_history_id === entry.id) });
    if (meals.length === max) break;
  }
  return meals;
};

/** What repeating a meal takes from the pantry as it is now. */
export const picksForRepeat = (meal: RecentMeal, lots: PantryItem[]): Pick[] =>
  meal.used.flatMap((event) => {
    const lot = lots.find((l) => same(l.ingredient_name, event.item_name));
    return lot ? [pickLot(lot, [event])] : [];
  });
