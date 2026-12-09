// Matching recipe ingredients to what's in the pantry.
//
// Imported recipes keep the author's whole line as the ingredient ("garlic
// cloves, minced"), while the pantry holds what you bought ("Garlic"), so the
// two are separate ingredient rows and rarely share an id. Both sides are
// reduced to the same cleaned name (see shoppingTerm) and matched on that.
import { shoppingTerm } from './shoppingTerm';
import { locationRank } from './storageLocation';

/** The name both sides are compared on: "3 Garlic Cloves, minced" -> "garlic". */
export function pantryKey(name: string): string {
  const key = shoppingTerm(name) || (name || '').toLowerCase().replace(/\s+/g, ' ').trim();
  // "carrot" and "carrots", "tomato" and "tomatoes" are the same thing.
  return key.replace(/oes$/, 'o').replace(/s$/, '');
}

export interface PantryRow {
  ingredient_id: number;
  name: string;
  quantity: number | string | null;
  unit: string | null;
  is_staple: boolean;
  // Lot details. Optional so callers that only need "is it on hand" can
  // select the original columns.
  id?: number;
  storage_location?: string | null;
  expiration_date?: string | null;
  is_frozen?: boolean | null;
}

/**
 * The order lots get used in: fridge first (soonest to expire first), then
 * the pantry shelf, then the freezer. Undated lots go last within a place.
 */
export function compareLots(a: PantryRow, b: PantryRow): number {
  const byPlace = locationRank(a) - locationRank(b);
  if (byPlace) return byPlace;
  const ae = a.expiration_date ? String(a.expiration_date) : null;
  const be = b.expiration_date ? String(b.expiration_date) : null;
  if (ae !== be) {
    if (ae === null) return 1;
    if (be === null) return -1;
    return ae < be ? -1 : 1;
  }
  return (a.id ?? 0) - (b.id ?? 0);
}

/**
 * Finds the pantry row for a recipe ingredient: the same ingredient if the
 * pantry has it, otherwise a pantry item with the same cleaned name. When an
 * ingredient has several lots, the one that would be used first is returned.
 */
export function pantryMatcher<T extends PantryRow>(rows: T[]) {
  const byId = new Map<number, T>();
  const byKey = new Map<string, T>();
  for (const row of [...rows].sort(compareLots)) {
    if (!byId.has(row.ingredient_id)) byId.set(row.ingredient_id, row);
    const key = pantryKey(row.name);
    if (key && !byKey.has(key)) byKey.set(key, row);
  }
  return (ingredientId: number, name: string): T | undefined =>
    byId.get(ingredientId) ?? byKey.get(pantryKey(name));
}

/**
 * Every pantry lot that is the same thing as a recipe ingredient — lots of
 * that ingredient plus lots filed under the same cleaned name — in the order
 * they'd be used (see compareLots).
 */
export function pantryMultiMatcher<T extends PantryRow>(rows: T[]) {
  const byId = new Map<number, T[]>();
  const byKey = new Map<string, T[]>();
  for (const row of [...rows].sort(compareLots)) {
    byId.set(row.ingredient_id, [...(byId.get(row.ingredient_id) ?? []), row]);
    const key = pantryKey(row.name);
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  return (ingredientId: number, name: string): T[] => {
    const own = byId.get(ingredientId) ?? [];
    const key = pantryKey(name);
    const same = key ? byKey.get(key) ?? [] : [];
    if (!same.length) return own;
    if (!own.length) return same;
    return Array.from(new Set([...own, ...same])).sort(compareLots);
  };
}
