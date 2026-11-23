// Matching recipe ingredients to what's in the pantry.
//
// Imported recipes keep the author's whole line as the ingredient ("garlic
// cloves, minced"), while the pantry holds what you bought ("Garlic"), so the
// two are separate ingredient rows and rarely share an id. Both sides are
// reduced to the same cleaned name (see shoppingTerm) and matched on that.
import { shoppingTerm } from './shoppingTerm';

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
}

/**
 * Finds the pantry row for a recipe ingredient: the same ingredient if the
 * pantry has it, otherwise a pantry item with the same cleaned name.
 */
export function pantryMatcher<T extends PantryRow>(rows: T[]) {
  const byId = new Map<number, T>();
  const byKey = new Map<string, T>();
  for (const row of rows) {
    byId.set(row.ingredient_id, row);
    const key = pantryKey(row.name);
    if (key && !byKey.has(key)) byKey.set(key, row);
  }
  return (ingredientId: number, name: string): T | undefined =>
    byId.get(ingredientId) ?? byKey.get(pantryKey(name));
}
