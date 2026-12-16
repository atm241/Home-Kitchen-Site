// Converting kitchen quantities between units.
//
// Mass converts to mass and volume to volume exactly. Crossing between them
// (cups of flour -> grams) or out of counts (2 chicken breasts -> lb) needs to
// know the food, so those go through a small curated table of densities and
// typical weights. Anything the table can't vouch for returns null rather
// than a guess, and callers fall back to their own safe behavior.
//
// Deterministic and dependency-free: no AI, no network.
import { pantryKey } from './pantryMatch';

const UNIT_ALIASES: Record<string, string> = {
  // volume
  cups: 'cup', c: 'cup',
  tablespoon: 'tbsp', tablespoons: 'tbsp', tbs: 'tbsp', tbsps: 'tbsp', tbl: 'tbsp',
  teaspoon: 'tsp', teaspoons: 'tsp', tsps: 'tsp',
  milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', mls: 'ml',
  liter: 'l', liters: 'l', litre: 'l', litres: 'l', ltr: 'l',
  'fluid ounce': 'fl oz', 'fluid ounces': 'fl oz', 'fl ounce': 'fl oz', 'fl ounces': 'fl oz', floz: 'fl oz',
  pint: 'pt', pints: 'pt', pts: 'pt',
  quart: 'qt', quarts: 'qt', qts: 'qt',
  gallon: 'gal', gallons: 'gal', gals: 'gal',
  // mass
  ounce: 'oz', ounces: 'oz', ozs: 'oz',
  pound: 'lb', pounds: 'lb', lbs: 'lb',
  gram: 'g', grams: 'g', gr: 'g',
  kilogram: 'kg', kilograms: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg',
  // counts and culinary units
  cloves: 'clove', cans: 'can', pinches: 'pinch', slices: 'slice', sprigs: 'sprig',
  stalks: 'stalk', rib: 'stalk', ribs: 'stalk',
  sticks: 'stick', bunches: 'bunch', heads: 'head',
  units: 'unit', count: 'unit', whole: 'unit', each: 'unit', piece: 'unit', pieces: 'unit',
  breast: 'unit', breasts: 'unit', item: 'unit', items: 'unit', '': 'unit',
};

/** One spelling per unit: "Tablespoons" -> "tbsp", "lbs." -> "lb", "" -> "unit". */
export const normalizeUnit = (unit: string | null | undefined): string => {
  const key = String(unit || '').toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
  return UNIT_ALIASES[key] ?? key;
};

/** Grams per unit. */
const MASS_G: Record<string, number> = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };

/** Milliliters per unit. A pinch is 1/16 teaspoon. */
const VOLUME_ML: Record<string, number> = {
  ml: 1, l: 1000, tsp: 4.92892, tbsp: 14.7868, 'fl oz': 29.5735,
  cup: 236.588, pt: 473.176, qt: 946.353, gal: 3785.41, pinch: 4.92892 / 16,
};

export const COUNT_UNITS = new Set(['unit', 'clove', 'slice', 'stick', 'can', 'bunch', 'head', 'stalk', 'sprig']);

/** What one of a counted unit weighs (g) or holds (ml). */
type PerUnit = { g?: number; ml?: number };

interface FoodProfile {
  /** Singular, lowercase names this profile answers to. The longest match wins. */
  names: string[];
  /** Grams per milliliter. */
  density?: number;
  /** Weights or volumes of counted units, keyed by canonical unit. */
  each?: Record<string, PerUnit>;
}

const CUP_ML = VOLUME_ML.cup;
/** Density from a "grams in one cup" figure, which is how baking tables quote it. */
const perCup = (grams: number) => grams / CUP_ML;

/** A standard 14.5 oz can. */
const CAN_G = 14.5 * MASS_G.oz;

const FOODS: FoodProfile[] = [
  // Liquids, close enough to water.
  { names: ['water'], density: 1 },
  { names: ['milk', 'whole milk', 'skim milk'], density: 1.03 },
  { names: ['broth', 'stock', 'chicken broth', 'beef broth', 'vegetable broth', 'chicken stock', 'beef stock', 'vegetable stock'], density: 1 },
  { names: ['cream', 'heavy cream', 'whipping cream', 'heavy whipping cream', 'half and half'], density: 1 },
  { names: ['buttermilk'], density: 1.03 },
  { names: ['soy sauce'], density: 1 },
  { names: ['vinegar', 'white vinegar', 'apple cider vinegar', 'rice vinegar', 'balsamic vinegar'], density: 1 },
  { names: ['wine', 'white wine', 'red wine'], density: 1 },
  { names: ['juice', 'orange juice'], density: 1 },
  { names: ['lemon juice'], density: 1, each: { unit: { ml: 45 } } },
  { names: ['lime juice'], density: 1, each: { unit: { ml: 30 } } },

  // Oils.
  { names: ['oil', 'olive oil', 'extra virgin olive oil', 'vegetable oil', 'canola oil', 'sesame oil', 'coconut oil'], density: 0.92 },

  // Baking and dry goods, quoted in grams per cup.
  { names: ['flour', 'all purpose flour', 'all-purpose flour', 'bread flour', 'wheat flour'], density: perCup(120) },
  { names: ['sugar', 'white sugar', 'granulated sugar'], density: perCup(200) },
  { names: ['brown sugar', 'light brown sugar', 'dark brown sugar'], density: perCup(220) },
  { names: ['powdered sugar', 'confectioners sugar', "confectioners' sugar", 'icing sugar'], density: perCup(120) },
  { names: ['rice', 'white rice', 'brown rice', 'jasmine rice', 'basmati rice'], density: perCup(185) },
  { names: ['oat', 'rolled oat', 'old fashioned oat', 'oatmeal'], density: perCup(90) },
  { names: ['butter', 'unsalted butter', 'salted butter'], density: perCup(227), each: { stick: { g: 113.4 } } },
  { names: ['honey', 'maple syrup'], density: perCup(340) },
  { names: ['peanut butter'], density: perCup(258) },
  { names: ['parmesan', 'parmesan cheese', 'parmigiano', 'parmigiano reggiano'], density: perCup(100) },
  { names: ['shredded cheese', 'cheese', 'cheddar', 'cheddar cheese', 'mozzarella', 'mozzarella cheese', 'monterey jack'], density: perCup(113) },
  { names: ['cream cheese'], density: perCup(232) },
  { names: ['sour cream', 'yogurt', 'greek yogurt', 'plain yogurt'], density: perCup(240) },
  { names: ['tomato paste'], density: perCup(262) },
  { names: ['salt', 'table salt', 'sea salt', 'kosher salt'], density: perCup(288) },

  // Things bought by the piece, in grams each.
  { names: ['garlic', 'garlic clove'], each: { clove: { g: 3 }, unit: { g: 3 }, head: { g: 30 } } },
  { names: ['onion', 'yellow onion', 'white onion', 'red onion'], each: { unit: { g: 150 } } },
  { names: ['shallot'], each: { unit: { g: 40 } } },
  { names: ['chicken breast', 'skinless chicken breast', 'boneless chicken breast'], each: { unit: { g: 170 } } },
  { names: ['chicken thigh', 'skinless chicken thigh', 'boneless chicken thigh'], each: { unit: { g: 115 } } },
  { names: ['egg', 'large egg'], each: { unit: { g: 50 } } },
  { names: ['carrot'], each: { unit: { g: 61 } } },
  { names: ['celery', 'celery stalk', 'celery rib'], each: { stalk: { g: 40 }, unit: { g: 40 } } },
  { names: ['tomato', 'roma tomato'], each: { unit: { g: 125 } } },
  { names: ['potato', 'russet potato', 'yukon gold potato'], each: { unit: { g: 170 } } },
  { names: ['sweet potato'], each: { unit: { g: 130 } } },
  { names: ['bell pepper', 'red bell pepper', 'green bell pepper', 'yellow bell pepper'], each: { unit: { g: 150 } } },
  { names: ['lemon'], each: { unit: { g: 60 } } },
  { names: ['lime'], each: { unit: { g: 45 } } },
  { names: ['avocado'], each: { unit: { g: 150 } } },
  { names: ['banana'], each: { unit: { g: 120 } } },
  { names: ['apple'], each: { unit: { g: 180 } } },
  { names: ['bread', 'sandwich bread', 'slice bread', 'sliced bread'], each: { slice: { g: 30 }, unit: { g: 30 } } },
  { names: ['bacon', 'bacon slice'], each: { slice: { g: 28 }, unit: { g: 28 } } },
  { names: ['tortilla', 'flour tortilla', 'corn tortilla'], each: { unit: { g: 45 } } },
];

/** Units that mean the same thing for any food. */
const GENERIC_EACH: Record<string, PerUnit> = { can: { g: CAN_G } };

/** "Chicken Breasts, boneless" -> "chicken breast boneless": lowercase, singular words. */
function cleanName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z' -]+/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((word) =>
      word.endsWith('oes') ? word.slice(0, -2)
        : word.endsWith('ies') && word.length > 4 ? `${word.slice(0, -3)}y`
          : word.endsWith('s') && !word.endsWith('ss') && word.length > 3 ? word.slice(0, -1)
            : word
    )
    .join(' ');
}

const NAME_INDEX: Array<{ name: string; profile: FoodProfile }> = FOODS
  .flatMap((profile) => profile.names.map((name) => ({ name: cleanName(name), profile })))
  .sort((a, b) => b.name.length - a.name.length);

const profileCache = new Map<string, FoodProfile | null>();

/**
 * The food profile a name refers to. The known name must end the cleaned
 * name, so it's the thing itself and not a modifier: "large eggs" is egg, but
 * "egg noodles" and "lemon zest" are not. The longest match wins ("olive oil"
 * over "oil", "peanut butter" over "butter").
 */
export function findFoodProfile(name: string | null | undefined): FoodProfile | null {
  if (!name) return null;
  const cached = profileCache.get(name);
  if (cached !== undefined) return cached;
  const candidates = Array.from(new Set([cleanName(pantryKey(name)), cleanName(name)])).filter(Boolean);
  let found: FoodProfile | null = null;
  for (const { name: known, profile } of NAME_INDEX) {
    if (candidates.some((candidate) => candidate === known || candidate.endsWith(` ${known}`))) {
      found = profile;
      break;
    }
  }
  if (profileCache.size > 5000) profileCache.clear();
  profileCache.set(name, found);
  return found;
}

/** A quantity expressed as grams and/or milliliters, whichever are known. */
interface Amount { g?: number; ml?: number }

function toAmount(quantity: number, unit: string, food: FoodProfile | null): Amount | null {
  const amount: Amount = {};
  if (unit in MASS_G) amount.g = quantity * MASS_G[unit];
  else if (unit in VOLUME_ML) amount.ml = quantity * VOLUME_ML[unit];
  else {
    const each = food?.each?.[unit] ?? GENERIC_EACH[unit];
    if (!each) return null;
    if (each.g !== undefined) amount.g = quantity * each.g;
    if (each.ml !== undefined) amount.ml = quantity * each.ml;
  }
  if (food?.density) {
    if (amount.g === undefined && amount.ml !== undefined) amount.g = amount.ml * food.density;
    if (amount.ml === undefined && amount.g !== undefined) amount.ml = amount.g / food.density;
  }
  return amount;
}

function fromAmount(amount: Amount, unit: string, food: FoodProfile | null): number | null {
  if (unit in MASS_G) return amount.g === undefined ? null : amount.g / MASS_G[unit];
  if (unit in VOLUME_ML) return amount.ml === undefined ? null : amount.ml / VOLUME_ML[unit];
  const each = food?.each?.[unit] ?? GENERIC_EACH[unit];
  if (!each) return null;
  if (each.g !== undefined && amount.g !== undefined) return amount.g / each.g;
  if (each.ml !== undefined && amount.ml !== undefined) return amount.ml / each.ml;
  return null;
}

/**
 * `quantity` of `fromUnit` expressed in `toUnit`, or null when that can't be
 * done reliably. `ingredientName` unlocks density and per-piece conversions
 * ("2 chicken breasts" -> 0.75 lb).
 */
export function convertQuantity(
  quantity: number,
  fromUnit: string | null | undefined,
  toUnit: string | null | undefined,
  ingredientName?: string
): number | null {
  if (!Number.isFinite(quantity)) return null;
  const from = normalizeUnit(fromUnit);
  const to = normalizeUnit(toUnit);
  if (from === to) return quantity;

  const food = findFoodProfile(ingredientName);
  const amount = toAmount(quantity, from, food);
  if (!amount) return null;
  const result = fromAmount(amount, to, food);
  if (result === null || !Number.isFinite(result)) return null;
  // Trim float noise (0.30000000000000004) without losing real precision.
  return Math.round(result * 1e6) / 1e6;
}

/** convertQuantity, trying each name in turn until one makes it possible. */
export function convertQuantityForNames(
  quantity: number,
  fromUnit: string | null | undefined,
  toUnit: string | null | undefined,
  names: Array<string | null | undefined>
): number | null {
  const tried = names.filter((name): name is string => Boolean(name));
  for (const name of tried.length ? tried : [undefined]) {
    const result = convertQuantity(quantity, fromUnit, toUnit, name);
    if (result !== null) return result;
  }
  return null;
}
