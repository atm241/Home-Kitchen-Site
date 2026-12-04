// Converting a recipe's amount into the unit the pantry counts in.
//
// Only conversions that don't depend on the food are made: volume to volume
// and weight to weight. "1 cup of rice" against a "2 lb" bag would need the
// rice's density, so it's reported as not convertible and left to the cook.
import { normalizeUnit } from './planGrocery';

const EXTRA_ALIASES: Record<string, string> = {
  milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', mls: 'ml',
  liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  'fl oz': 'fl oz', 'fl. oz': 'fl oz', 'fluid ounce': 'fl oz', 'fluid ounces': 'fl oz', floz: 'fl oz',
  pint: 'pt', pints: 'pt', quart: 'qt', quarts: 'qt', gallon: 'gal', gallons: 'gal',
  g: 'g', gr: 'g', kgs: 'kg', lb: 'lb', oz: 'oz',
};

/** Milliliters per unit. US customary measures. */
const VOLUME_ML: Record<string, number> = {
  tsp: 4.92892, tbsp: 14.7868, cup: 236.588, 'fl oz': 29.5735,
  pt: 473.176, qt: 946.353, gal: 3785.41, ml: 1, l: 1000,
};

/** Grams per unit. A bare "oz" is taken as weight. */
const WEIGHT_G: Record<string, number> = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };

/** One spelling per unit: "Tablespoons" -> "tbsp", "" -> "unit". */
export function canonicalUnit(unit: string | null | undefined): string {
  const key = String(unit || '').toLowerCase().trim().replace(/\.$/, '').replace(/\s+/g, ' ');
  return EXTRA_ALIASES[key] ?? normalizeUnit(key);
}

/**
 * `quantity` of `from` expressed in `to`, or null when the two can't be
 * converted without knowing the food.
 */
export function convertQuantity(quantity: number, from: string | null | undefined, to: string | null | undefined): number | null {
  const a = canonicalUnit(from);
  const b = canonicalUnit(to);
  if (a === b) return quantity;
  if (a in VOLUME_ML && b in VOLUME_ML) return (quantity * VOLUME_ML[a]) / VOLUME_ML[b];
  if (a in WEIGHT_G && b in WEIGHT_G) return (quantity * WEIGHT_G[a]) / WEIGHT_G[b];
  return null;
}
