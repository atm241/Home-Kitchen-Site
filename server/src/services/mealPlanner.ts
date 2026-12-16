import pool from '../config/database';
import { pantryKey } from './pantryMatch';
import { krogerSearchTerm } from './krogerService';
import { shoppingTerm } from './shoppingTerm';
import { loadShelfLifeTable, shelfLifeDaysFrom, ShelfLifeRow } from './shelfLife';
import { getLatestLedgerPrices, LedgerPrice } from './priceLedger';

// Auto meal planner: fills breakfast/lunch/dinner slots for a date range from
// the household's own cookbook, aiming at daily calorie and nutrient goals.

export type Slot = 'breakfast' | 'lunch' | 'dinner';
export const SLOTS: Slot[] = ['breakfast', 'lunch', 'dinner'];

export interface PlannerGoals {
  start_date: string;
  period_days: number;
  daily_calories: number | null;
  protein_goal: number | null;
  fiber_goal: number | null;
  carbs_limit: number | null;
  fat_limit: number | null;
  meal_slots: Slot[];
  servings: number;
  budget_amount: number | null;
}

export interface PlanMeal {
  date: string;
  slot: Slot;
  recipe_id: number;
  servings: number;
  pinned?: boolean;       // chosen by the person; keep it on regenerate
  existing_id?: number;   // already on the calendar; never changed here
  /** Why the planner likes this meal ("Uses expiring spinach"). Output only; ignored on input. */
  reasons?: string[];
}

export interface RecipeInfo {
  id: number;
  name: string;
  category: string | null;
  servings: number;
  calories: number | null;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
  fiber: number | null;
  image_url: string | null;
  is_favorite: boolean;
  total_time: number | null;
  ingredients: string[];   // normalized names
  pantryShare: number;     // 0..1 of ingredients already on hand
  estimatedCost: number | null;
  unpricedIngredients: number;
  pricedIngredients: number;
}

export interface IngredientPrice {
  productId: string;
  price: number;
}

export interface PlannerContext {
  recipes: Map<number, RecipeInfo>;
  onHand: Set<string>;
  ingredientPrices: Map<string, IngredientPrice>;
  recentlyCooked: Set<number>;
  existing: PlanMeal[];
  /** Ingredients that keep for months (rice, oil, spices): bought once per plan, not every week. */
  longLife?: Set<string>;
  /** Unfrozen pantry items that expire during the plan (soonest lot per ingredient). */
  expiringSoon?: Map<string, ExpiringItem>;
  /** Ingredients that spoil within PERISHABLE_DAYS of purchase (herbs, produce, dairy). */
  perishables?: Set<string>;
  /** Ingredients whose store price is currently a promotion. */
  onSale?: Set<string>;
  /** Where ingredientPrices came from: live store prices, the household's receipts, or both. */
  priceSource?: PriceSource;
  /** How to show an ingredient key to people ("cilantro" rather than its cleaned key). */
  displayNames?: Map<string, string>;
}

export type PriceSource = 'store' | 'receipt' | 'mixed' | 'none';

export interface ExpiringItem {
  expiresOn: string;
  /** Days from the plan's start until it expires (0 = the first planned day). */
  daysUntilExpiry: number;
  name: string;
}

/** Shelf life, in days, at which an ingredient counts as a long-life staple. */
export const LONG_LIFE_DAYS = 90;
/** Shelf life, in days, at or under which a bought ingredient is worth sharing across the week's meals. */
export const PERISHABLE_DAYS = 14;
/** The same recipe again within this many days counts as a close repeat (planned leftovers excepted). */
export const MIN_REPEAT_GAP_DAYS = 4;
const CLOSE_REPEAT_PENALTY = 3.0;
/** Fewer recipes than this for a planned meal suggests adding the budget staples pack. */
const SMALL_POOL = 8;

// How well a recipe category suits each meal. 0 / missing = never offered.
const AFFINITY: Record<Slot, Record<string, number>> = {
  breakfast: { Breakfast: 1 },
  lunch: { Lunch: 1, Salads: 0.9, 'Soups & Stews': 0.9, Dinner: 0.7, __none: 0.5 },
  dinner: { Dinner: 1, 'Soups & Stews': 0.85, Lunch: 0.6, Salads: 0.5, __none: 0.6 },
};

// Share of the day's calories each meal should carry. Not renormalized when
// a meal is skipped: planning only dinners shouldn't mean a 2,000-cal dinner.
const CALORIE_SHARE: Record<Slot, number> = { breakfast: 0.25, lunch: 0.35, dinner: 0.4 };

export const affinity = (recipe: RecipeInfo, slot: Slot) =>
  AFFINITY[slot][recipe.category ?? '__none'] ?? 0;

// Recipe lines and pantry items are compared on their cleaned names, so
// "garlic cloves, minced" in two recipes, and "Garlic" in the pantry, are all
// the same thing (see pantryMatch).
const norm = (name: string) => pantryKey(name);

// ---------- Dates (plain YYYY-MM-DD strings, no time zones) ----------

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekStart(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return addDays(date, -d.getUTCDay()); // weeks start on Sunday, like the client
}

export const planDates = (goals: PlannerGoals) =>
  Array.from({ length: goals.period_days }, (_, i) => addDays(goals.start_date, i));

// ---------- Loading ----------

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function loadContext(householdId: number, from: string, to: string): Promise<PlannerContext> {
  const [recipesRes, ingRes, pantryRes, historyRes, mealsRes, storeRes, expiringRes, ledger] = await Promise.all([
    pool.query(
      `SELECT id, name, category, servings, calories, protein, carbs, fat, fiber, image_url,
              is_favorite, COALESCE(prep_time, 0) + COALESCE(cook_time, 0) AS total_time
       FROM recipes WHERE household_id = $1`,
      [householdId]
    ),
    pool.query(
      `SELECT ri.recipe_id, i.name, i.category FROM recipe_ingredients ri
       JOIN ingredients i ON i.id = ri.ingredient_id
       JOIN recipes r ON r.id = ri.recipe_id
       WHERE r.household_id = $1`,
      [householdId]
    ),
    pool.query(
      `SELECT i.name FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
       WHERE p.household_id = $1 AND (p.is_staple OR COALESCE(p.quantity, 1) > 0)`,
      [householdId]
    ),
    pool.query(
      `SELECT DISTINCT recipe_id FROM cook_history
       WHERE household_id = $1 AND recipe_id IS NOT NULL AND cooked_at >= CURRENT_DATE - 7`,
      [householdId]
    ).catch(() => ({ rows: [] as Array<{ recipe_id: number }> })),
    pool.query(
      `SELECT id, recipe_id, to_char(meal_date, 'YYYY-MM-DD') AS date, LOWER(meal_type) AS slot, servings
       FROM scheduled_meals
       WHERE household_id = $1 AND meal_date BETWEEN $2 AND $3 AND recipe_id IS NOT NULL`,
      [householdId, from, to]
    ),
    pool.query('SELECT kroger_location_id FROM households WHERE id = $1', [householdId]),
    pool.query(
      `SELECT i.name, to_char(p.expiration_date, 'YYYY-MM-DD') AS expires_on,
              GREATEST(0, p.expiration_date - $2::date) AS days_left
       FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
       WHERE p.household_id = $1 AND NOT p.is_frozen AND p.expiration_date IS NOT NULL
         AND p.expiration_date BETWEEN $2 AND $3
         AND (p.is_staple OR COALESCE(p.quantity, 1) > 0)
       ORDER BY p.expiration_date, p.id`,
      [householdId, from, to]
    ),
    // Receipt prices stand in for store prices the household doesn't have.
    getLatestLedgerPrices(householdId).catch(() => new Map<string, LedgerPrice>()),
  ]);
  const shelfTable: ShelfLifeRow[] = await loadShelfLifeTable().catch(() => []);

  const onHand = new Set<string>(pantryRes.rows.map((r) => norm(r.name)));
  const storeLocationId = storeRes.rows[0]?.kroger_location_id as string | undefined;
  const terms = Array.from(new Set(
    ingRes.rows.map((row) => krogerSearchTerm(row.name)).filter(Boolean)
  ));
  const cachedPrices = storeLocationId && terms.length
    ? await pool.query(
      `SELECT term, product_id, COALESCE(promo_price, price) AS price,
              (promo_price IS NOT NULL AND promo_price > 0 AND promo_price < price) AS on_sale
       FROM kroger_price_cache
       WHERE location_id = $1 AND term = ANY($2::text[])
         AND fetched_at > CURRENT_TIMESTAMP - INTERVAL '3 days'
         AND product_id IS NOT NULL AND COALESCE(promo_price, price) > 0`,
      [storeLocationId, terms]
    )
    : { rows: [] as Array<{ term: string; product_id: string; price: string | number; on_sale: boolean }> };
  const pricesByTerm = new Map(
    cachedPrices.rows.map((row) => [row.term, { productId: row.product_id, price: Number(row.price), onSale: !!row.on_sale }])
  );
  const ingredientPrices = new Map<string, IngredientPrice>();
  const onSale = new Set<string>();
  const displayNames = new Map<string, string>();
  let storePriced = 0;
  let receiptPriced = 0;
  for (const row of ingRes.rows) {
    const key = norm(row.name);
    if (!displayNames.has(key)) displayNames.set(key, String(row.name).trim().toLowerCase());
    if (ingredientPrices.has(key)) continue;
    const term = krogerSearchTerm(row.name);
    const store = term ? pricesByTerm.get(term) : undefined;
    if (store) {
      ingredientPrices.set(key, { productId: store.productId, price: store.price });
      if (store.onSale) onSale.add(key);
      storePriced++;
      continue;
    }
    const paid = ledger.get(key);
    if (paid && paid.price > 0) {
      ingredientPrices.set(key, { productId: `receipt:${key}`, price: paid.price });
      receiptPriced++;
    }
  }
  const priceSource: PriceSource = storePriced && receiptPriced ? 'mixed'
    : storePriced ? 'store' : receiptPriced ? 'receipt' : 'none';

  const longLife = new Set<string>();
  const perishables = new Set<string>();
  for (const row of ingRes.rows) {
    const days = shelfLifeDaysFrom(shelfTable, row.name, row.category);
    if (days === null) continue;
    if (days >= LONG_LIFE_DAYS) longLife.add(norm(row.name));
    else if (days <= PERISHABLE_DAYS) perishables.add(norm(row.name));
  }

  // Rows come soonest first, so the first lot seen per ingredient is the one to rescue.
  const expiringSoon = new Map<string, ExpiringItem>();
  for (const row of expiringRes.rows) {
    const key = norm(row.name);
    if (!expiringSoon.has(key)) {
      expiringSoon.set(key, { expiresOn: row.expires_on, daysUntilExpiry: Number(row.days_left), name: String(row.name) });
    }
  }

  const ingredientsByRecipe = new Map<number, string[]>();
  for (const row of ingRes.rows) {
    const list = ingredientsByRecipe.get(row.recipe_id) ?? [];
    const n = norm(row.name);
    if (!list.includes(n)) list.push(n);
    ingredientsByRecipe.set(row.recipe_id, list);
  }

  const recipes = new Map<number, RecipeInfo>();
  for (const r of recipesRes.rows) {
    const ingredients = ingredientsByRecipe.get(r.id) ?? [];
    const recipeProducts = new Set<string>();
    let estimatedCost = 0;
    let pricedIngredients = 0;
    let unpricedIngredients = 0;
    for (const ingredient of ingredients) {
      if (!shoppingTerm(ingredient)) continue;
      const price = ingredientPrices.get(ingredient);
      if (!price) {
        unpricedIngredients++;
      } else {
        pricedIngredients++;
        if (!recipeProducts.has(price.productId)) {
          recipeProducts.add(price.productId);
          estimatedCost += price.price;
        }
      }
    }
    recipes.set(r.id, {
      id: r.id,
      name: r.name,
      category: r.category,
      servings: Math.max(1, Number(r.servings) || 1),
      calories: num(r.calories),
      protein: num(r.protein),
      carbs: num(r.carbs),
      fat: num(r.fat),
      fiber: num(r.fiber),
      image_url: r.image_url,
      is_favorite: !!r.is_favorite,
      total_time: Number(r.total_time) || null,
      ingredients,
      pantryShare: ingredients.length ? ingredients.filter((i) => onHand.has(i)).length / ingredients.length : 0,
      estimatedCost: pricedIngredients > 0 ? Math.round(estimatedCost * 100) / 100 : null,
      pricedIngredients,
      unpricedIngredients,
    });
  }

  const existing: PlanMeal[] = mealsRes.rows.map((m) => ({
    date: m.date,
    slot: (SLOTS.includes(m.slot) ? m.slot : 'dinner') as Slot,
    recipe_id: m.recipe_id,
    servings: m.servings,
    existing_id: m.id,
  }));

  return {
    recipes,
    onHand,
    ingredientPrices,
    recentlyCooked: new Set(historyRes.rows.map((r) => r.recipe_id)),
    existing,
    longLife,
    expiringSoon,
    perishables,
    onSale,
    priceSource,
    displayNames,
  };
}

// ---------- Scoring ----------

type Nutrient = 'protein' | 'fiber' | 'carbs' | 'fat';

/** Goals that enough recipes have data for. Others are ignored (with a warning). */
export function usableGoals(goals: PlannerGoals, ctx: PlannerContext) {
  const all = Array.from(ctx.recipes.values());
  const coverage = (key: Nutrient | 'calories') =>
    all.length ? all.filter((r) => r[key] !== null).length / all.length : 0;
  return {
    calories: goals.daily_calories && coverage('calories') >= 0.3 ? goals.daily_calories : null,
    protein: goals.protein_goal && coverage('protein') >= 0.3 ? goals.protein_goal : null,
    fiber: goals.fiber_goal && coverage('fiber') >= 0.3 ? goals.fiber_goal : null,
    carbs: goals.carbs_limit && coverage('carbs') >= 0.3 ? goals.carbs_limit : null,
    fat: goals.fat_limit && coverage('fat') >= 0.3 ? goals.fat_limit : null,
  };
}

type Usable = ReturnType<typeof usableGoals>;

export interface DayTotals {
  date: string;
  calories: number;
  protein: number;
  fiber: number;
  carbs: number;
  fat: number;
  unknown: number; // meals without calorie info
  target: number | null;
}

/** Per-person totals for each day, counting meals without data as on-target for their slot. */
export function dayTotals(meals: PlanMeal[], goals: PlannerGoals, ctx: PlannerContext, usable: Usable): DayTotals[] {
  const byDate = new Map<string, DayTotals>();
  for (const date of planDates(goals)) {
    const shares = goals.meal_slots.reduce((s, slot) => s + CALORIE_SHARE[slot], 0);
    byDate.set(date, {
      date, calories: 0, protein: 0, fiber: 0, carbs: 0, fat: 0, unknown: 0,
      target: usable.calories ? Math.round(usable.calories * shares) : null,
    });
  }
  for (const meal of meals) {
    const day = byDate.get(meal.date);
    const r = ctx.recipes.get(meal.recipe_id);
    if (!day || !r) continue;
    const share = CALORIE_SHARE[meal.slot] ?? 0.3;
    if (r.calories === null) {
      day.unknown++;
      if (usable.calories) day.calories += usable.calories * share;
    } else {
      day.calories += r.calories;
    }
    // Missing nutrient data counts as exactly meeting that meal's share.
    day.protein += r.protein ?? (usable.protein ?? 0) * share;
    day.fiber += r.fiber ?? (usable.fiber ?? 0) * share;
    day.carbs += r.carbs ?? (usable.carbs ?? 0) * share;
    day.fat += r.fat ?? (usable.fat ?? 0) * share;
  }
  return Array.from(byDate.values());
}

function daysBetween(a: string, b: string) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

const EMPTY_SET: Set<string> = new Set();
const EMPTY_EXPIRING: Map<string, ExpiringItem> = new Map();

const fallbackPrices = new WeakMap<PlannerContext, number | null>();
/**
 * Stand-in price for an ingredient with no store price: the median of the
 * household's known product prices. Without it, unpriced ingredients count as
 * free and half-priced recipes look cheaper than fully priced ones.
 */
export function fallbackPrice(ctx: PlannerContext): number | null {
  if (fallbackPrices.has(ctx)) return fallbackPrices.get(ctx)!;
  const byProduct = new Map<string, number>();
  ctx.ingredientPrices.forEach((p) => byProduct.set(p.productId, p.price));
  const prices = [...byProduct.values()].sort((a, b) => a - b);
  const mid = Math.floor(prices.length / 2);
  const median = prices.length === 0 ? null
    : prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
  fallbackPrices.set(ctx, median);
  return median;
}

// Waste terms (all rewards, so they lower the score).
/** Reward for the first meal that uses an expiring item before it expires... */
const EXPIRY_REWARD = 1.2;
/** ...plus this much per day sooner than EXPIRY_URGENT_DAYS that it expires. */
const EXPIRY_URGENCY_PER_DAY = 0.25;
const EXPIRY_URGENT_DAYS = 5;
/** Per day into the plan, for each meal using an expiring item: use it early, not on its last day. */
const EXPIRY_LATE_PER_DAY = 0.01;
/** Reward for a bought perishable's second and third meal in the same week. */
const PERISHABLE_REUSE = [0, 0, 0.35, 0.15];
const SALE_REWARD = 0.2;

export const expiryUrgency = (item: ExpiringItem) =>
  EXPIRY_REWARD + Math.max(0, (EXPIRY_URGENT_DAYS - item.daysUntilExpiry) * EXPIRY_URGENCY_PER_DAY);

interface DayAgg { count: number; calories: number; protein: number; fiber: number; carbs: number; fat: number }
interface Refs { ingredients: Map<string, number>; products: Map<string, { count: number; price: number }> }

/**
 * The plan's score, kept up to date as meals are added and removed, so the
 * search can try thousands of swaps without rescoring the whole plan each
 * time. Lower is better. score() builds one from scratch; it is the only
 * definition of the score.
 *
 * Shopping is counted per 7-day block (you'd shop again after a week),
 * except long-life staples, which are bought once for the whole plan.
 */
export class PlanScorer {
  private readonly shares: number;
  private readonly longLife: Set<string>;
  private readonly recipeShopping = new Map<number, { buy: string[]; cost: string[]; expiring: string[] }>();
  private readonly expiringSoon: Map<string, ExpiringItem>;
  private readonly perishables: Set<string>;
  private readonly onSale: Set<string>;
  /** Meals using each expiring item on or before its expiry date. */
  private expiringUses = new Map<string, number>();
  private waste = 0;
  private days = new Map<string, DayAgg>();
  private dayPenalty = 0;
  private fit = 0;
  private uses = new Map<number, PlanMeal[]>();
  private varietyByRecipe = new Map<number, number>();
  private variety = 0;
  private buyBlocks = new Map<string, Map<string, number>>();
  private costBlocks = new Map<string, Refs>();
  /** Distinct ingredients to buy, summed over blocks (skips meals already on the calendar). */
  items = 0;
  private costTotal = 0;
  private priced = 0;
  private unpriced = 0;
  private readonly planDateSet: Set<string>;
  private readonly fallback: number | null;

  constructor(private goals: PlannerGoals, private ctx: PlannerContext, private usable: Usable) {
    this.shares = goals.meal_slots.reduce((s, slot) => s + CALORIE_SHARE[slot], 0);
    this.fallback = fallbackPrice(ctx);
    this.longLife = ctx.longLife ?? EMPTY_SET;
    this.expiringSoon = ctx.expiringSoon ?? EMPTY_EXPIRING;
    this.perishables = ctx.perishables ?? EMPTY_SET;
    this.onSale = ctx.onSale ?? EMPTY_SET;
    this.planDateSet = new Set(planDates(goals));
  }

  addAll(meals: PlanMeal[]) {
    for (const m of meals) this.add(m);
    return this;
  }

  total(): number {
    let penalty = this.dayPenalty + this.fit + this.variety + this.waste;
    penalty += (this.goals.budget_amount ? 0.04 : 0.015) * this.items;
    // Budget pressure uses the full estimate, unpriced items included, so a
    // recipe doesn't look cheap just because its ingredients have no price.
    if (this.goals.budget_amount && this.priced > 0) penalty += 2 * this.estimatedTotal() / this.goals.budget_amount;
    return penalty;
  }

  /** Priced total plus unpriced ingredients at the fallback price. */
  estimatedTotal() {
    return this.costTotal + this.unpriced * (this.fallback ?? 0);
  }

  /**
   * total is what known store prices add up to; unpriced_estimate is the
   * guess for the rest, kept separate so the screen can say which is which.
   */
  cost() {
    return {
      total: Math.round(this.costTotal * 100) / 100,
      priced_ingredients: this.priced,
      unpriced_ingredients: this.unpriced,
      unpriced_estimate: Math.round(this.unpriced * (this.fallback ?? 0) * 100) / 100,
    };
  }

  add(meal: PlanMeal) { this.apply(meal, 1); }
  remove(meal: PlanMeal) { this.apply(meal, -1); }

  private apply(meal: PlanMeal, sign: 1 | -1) {
    const r = this.ctx.recipes.get(meal.recipe_id);
    if (!r) return;
    this.applyDay(meal, r, sign);
    if (!meal.existing_id) this.fit += sign * this.mealFit(meal, r);
    this.applyVariety(meal, r, sign);
    this.applyShopping(meal, r, sign);
    this.applyExpiring(meal, r, sign);
  }

  /** The rescue reward goes to the first timely use of each expiring item (ref-counted, so order doesn't matter). */
  private applyExpiring(meal: PlanMeal, r: RecipeInfo, sign: 1 | -1) {
    const { expiring } = this.shopping(r);
    if (expiring.length === 0) return;
    const day = daysBetween(this.goals.start_date, meal.date);
    for (const ing of expiring) {
      const item = this.expiringSoon.get(ing)!;
      if (meal.date > item.expiresOn) continue;
      const n = (this.expiringUses.get(ing) ?? 0) + sign;
      if (n === 0) this.expiringUses.delete(ing); else this.expiringUses.set(ing, n);
      if (n === 1 && sign > 0) this.waste -= expiryUrgency(item);
      if (n === 0 && sign < 0) this.waste += expiryUrgency(item);
      this.waste += sign * EXPIRY_LATE_PER_DAY * Math.max(0, day);
    }
  }

  private mealFit(meal: PlanMeal, r: RecipeInfo) {
    let p = (1 - affinity(r, meal.slot)) * 0.6;
    if (this.usable.calories && r.calories === null) p += 0.15;
    if (r.is_favorite) p -= 0.08;
    p -= 0.25 * r.pantryShare;
    if (this.ctx.recentlyCooked.has(r.id)) p += 0.1;
    return p;
  }

  // Per-person totals for the day; meals without data count as on-target for their slot.
  private applyDay(meal: PlanMeal, r: RecipeInfo, sign: 1 | -1) {
    if (!this.planDateSet.has(meal.date)) return;
    const u = this.usable;
    const day = this.days.get(meal.date) ?? { count: 0, calories: 0, protein: 0, fiber: 0, carbs: 0, fat: 0 };
    this.dayPenalty -= this.penaltyFor(day);
    const share = CALORIE_SHARE[meal.slot] ?? 0.3;
    day.count += sign;
    day.calories += sign * (r.calories ?? (u.calories ? u.calories * share : 0));
    day.protein += sign * (r.protein ?? (u.protein ?? 0) * share);
    day.fiber += sign * (r.fiber ?? (u.fiber ?? 0) * share);
    day.carbs += sign * (r.carbs ?? (u.carbs ?? 0) * share);
    day.fat += sign * (r.fat ?? (u.fat ?? 0) * share);
    if (day.count === 0) this.days.delete(meal.date);
    else this.days.set(meal.date, day);
    this.dayPenalty += this.penaltyFor(day);
  }

  private penaltyFor(day: DayAgg) {
    if (day.count === 0) return 0;
    const u = this.usable;
    const shares = this.shares;
    let p = 0;
    const target = u.calories ? Math.round(u.calories * shares) : null;
    if (target) p += 2.0 * Math.abs(day.calories - target) / target;
    if (u.protein) p += 1.5 * Math.max(0, u.protein * shares - day.protein) / (u.protein * shares);
    if (u.fiber) p += 1.0 * Math.max(0, u.fiber * shares - day.fiber) / (u.fiber * shares);
    if (u.carbs) p += 1.0 * Math.max(0, day.carbs - u.carbs * shares) / (u.carbs * shares);
    if (u.fat) p += 1.0 * Math.max(0, day.fat - u.fat * shares) / (u.fat * shares);
    return p;
  }

  // Variety. Dinner followed by the same thing for next day's lunch is
  // leftovers, which is a feature, so that pair doesn't count as a repeat.
  private applyVariety(meal: PlanMeal, r: RecipeInfo, sign: 1 | -1) {
    const list = this.uses.get(r.id) ?? [];
    if (sign > 0) list.push(meal);
    else {
      const i = list.indexOf(meal);
      if (i >= 0) list.splice(i, 1);
    }
    this.uses.set(r.id, list);
    this.variety -= this.varietyByRecipe.get(r.id) ?? 0;
    const v = varietyPenalty(list);
    this.varietyByRecipe.set(r.id, v);
    this.variety += v;
  }

  private shopping(r: RecipeInfo) {
    let s = this.recipeShopping.get(r.id);
    if (!s) {
      const buy = r.ingredients.filter((i) => !this.ctx.onHand.has(i));
      const expiring = r.ingredients.filter((i) => this.expiringSoon.has(i));
      s = { buy, cost: buy.filter((i) => shoppingTerm(i)), expiring };
      this.recipeShopping.set(r.id, s);
    }
    return s;
  }

  private block(meal: PlanMeal, ingredient: string) {
    return shoppingBlock(this.goals, this.ctx, meal, ingredient);
  }

  private applyShopping(meal: PlanMeal, r: RecipeInfo, sign: 1 | -1) {
    const { buy, cost } = this.shopping(r);
    if (!meal.existing_id) {
      for (const ing of buy) {
        const key = this.block(meal, ing);
        const block = this.buyBlocks.get(key) ?? new Map<string, number>();
        const n = (block.get(ing) ?? 0) + sign;
        if (n === 0 && sign < 0) this.items--;
        if (n === 1 && sign > 0) this.items++;
        // Count after adding, count before removing: the use this meal adds or takes away.
        const nth = sign > 0 ? n : n + 1;
        if (nth === 1 && this.onSale.has(ing)) this.waste -= sign * SALE_REWARD;
        if (nth < PERISHABLE_REUSE.length && this.perishables.has(ing)) this.waste -= sign * PERISHABLE_REUSE[nth];
        if (n === 0) block.delete(ing); else block.set(ing, n);
        this.buyBlocks.set(key, block);
      }
    }
    for (const ing of cost) {
      const key = this.block(meal, ing);
      const block = this.costBlocks.get(key) ?? { ingredients: new Map(), products: new Map() };
      this.costBlocks.set(key, block);
      const n = (block.ingredients.get(ing) ?? 0) + sign;
      if (n === 0) block.ingredients.delete(ing); else block.ingredients.set(ing, n);
      const appeared = n === 1 && sign > 0;
      const gone = n === 0 && sign < 0;
      if (!appeared && !gone) continue;
      const price = this.ctx.ingredientPrices.get(ing);
      if (!price) { this.unpriced += sign; continue; }
      this.priced += sign;
      const product = block.products.get(price.productId) ?? { count: 0, price: price.price };
      product.count += sign;
      if (product.count === 1 && sign > 0) this.costTotal += product.price;
      if (product.count === 0) { this.costTotal -= product.price; block.products.delete(price.productId); }
      else block.products.set(price.productId, product);
    }
  }
}

/** Close repeats (within MIN_REPEAT_GAP_DAYS, not planned leftovers) in a recipe's uses, in date order. */
function closeRepeatPairs(list: PlanMeal[]) {
  const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date) || SLOTS.indexOf(a.slot) - SLOTS.indexOf(b.slot));
  let repeats = 0;
  const close: Array<[PlanMeal, PlanMeal]> = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const gap = daysBetween(prev.date, cur.date);
    if (prev.slot === 'dinner' && cur.slot === 'lunch' && gap === 1) continue;
    repeats++;
    if (gap < MIN_REPEAT_GAP_DAYS) close.push([prev, cur]);
  }
  return { repeats, close };
}

function varietyPenalty(list: PlanMeal[]) {
  if (list.length < 2) return 0;
  const { repeats, close } = closeRepeatPairs(list);
  // A close repeat outweighs any grocery saving, so it only happens when the
  // slot has too few recipes to avoid it.
  return CLOSE_REPEAT_PENALTY * close.length + 0.35 * Math.pow(repeats, 1.3);
}

/** Distinct ingredients to buy (see PlanScorer for how shopping is counted). */
export function itemsToBuy(meals: PlanMeal[], goals: PlannerGoals, ctx: PlannerContext): number {
  return new PlanScorer(goals, ctx, usableGoals(goals, ctx)).addAll(meals).items;
}

export function estimatePlanCost(meals: PlanMeal[], goals: PlannerGoals, ctx: PlannerContext) {
  return new PlanScorer(goals, ctx, usableGoals(goals, ctx)).addAll(meals).cost();
}

/** Lower is better. */
export function score(meals: PlanMeal[], goals: PlannerGoals, ctx: PlannerContext, usable: Usable): number {
  return new PlanScorer(goals, ctx, usable).addAll(meals).total();
}

// ---------- Search ----------

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function candidatesFor(slot: Slot, ctx: PlannerContext): RecipeInfo[] {
  return Array.from(ctx.recipes.values()).filter((r) => affinity(r, slot) > 0);
}

export interface GenerateResult {
  meals: PlanMeal[];
  warnings: string[];
  /** The cookbook is too thin or too pricey for these goals; the budget staples pack would help. */
  suggestStaples: boolean;
}

export function generatePlan(
  goals: PlannerGoals,
  ctx: PlannerContext,
  opts: { pinned?: PlanMeal[]; keepExisting?: boolean; seed?: number } = {}
): GenerateResult {
  const usable = usableGoals(goals, ctx);
  const rng = mulberry32(opts.seed ?? Date.now());
  const warnings: string[] = [];

  const keepExisting = opts.keepExisting !== false;
  const existing = keepExisting ? ctx.existing : [];
  const taken = new Set(existing.map((m) => `${m.date}|${m.slot}`));

  const pinned = (opts.pinned ?? []).filter(
    (m) => ctx.recipes.has(m.recipe_id) && !taken.has(`${m.date}|${m.slot}`) && goals.meal_slots.includes(m.slot)
  ).map((m) => ({ ...m, pinned: true, servings: m.servings || goals.servings }));
  pinned.forEach((m) => taken.add(`${m.date}|${m.slot}`));

  const pools: Record<Slot, RecipeInfo[]> = {
    breakfast: candidatesFor('breakfast', ctx),
    lunch: candidatesFor('lunch', ctx),
    dinner: candidatesFor('dinner', ctx),
  };

  const free: Array<{ date: string; slot: Slot }> = [];
  for (const date of planDates(goals)) {
    for (const slot of SLOTS) {
      if (!goals.meal_slots.includes(slot) || taken.has(`${date}|${slot}`)) continue;
      if (pools[slot].length === 0) continue;
      free.push({ date, slot });
    }
  }

  const meals: PlanMeal[] = [...existing, ...pinned];
  const fixedCount = meals.length;
  const scorer = new PlanScorer(goals, ctx, usable).addAll(meals);

  // Greedy pass, with a little noise so "Regenerate" gives a different plan.
  for (const spot of free) {
    let best: RecipeInfo | null = null;
    let bestScore = Infinity;
    for (const r of pools[spot.slot]) {
      const trial: PlanMeal = { date: spot.date, slot: spot.slot, recipe_id: r.id, servings: goals.servings };
      scorer.add(trial);
      const s = scorer.total() + rng() * 0.15;
      scorer.remove(trial);
      if (s < bestScore) { bestScore = s; best = r; }
    }
    if (best) {
      const meal: PlanMeal = { date: spot.date, slot: spot.slot, recipe_id: best.id, servings: goals.servings };
      meals.push(meal);
      scorer.add(meal);
    }
  }

  // Improvement passes: try every alternative in every free slot.
  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    let current = scorer.total();
    for (let i = fixedCount; i < meals.length; i++) {
      const original = meals[i];
      for (const r of pools[original.slot]) {
        if (r.id === meals[i].recipe_id) continue;
        const prev = meals[i];
        const candidate = { ...original, recipe_id: r.id };
        scorer.remove(prev);
        scorer.add(candidate);
        const s = scorer.total();
        if (s < current - 1e-6) {
          current = s;
          improved = true;
          meals[i] = candidate;
        } else {
          scorer.remove(candidate);
          scorer.add(prev);
        }
      }
    }
    if (!improved) break;
  }

  // Warnings people can act on
  let suggestStaples = false;
  for (const slot of goals.meal_slots) {
    const n = pools[slot].length;
    if (n === 0) warnings.push(`No ${slot} recipes in your cookbook yet, so ${slot}s are left empty.`);
    if (n < SMALL_POOL) suggestStaples = true;
  }
  const closeBySlot = new Map<Slot, number>();
  const byRecipe = new Map<number, PlanMeal[]>();
  for (const m of meals) byRecipe.set(m.recipe_id, [...(byRecipe.get(m.recipe_id) ?? []), m]);
  byRecipe.forEach((list) => {
    for (const [prev, cur] of closeRepeatPairs(list).close) {
      if (prev.existing_id && cur.existing_id) continue;
      closeBySlot.set(cur.slot, (closeBySlot.get(cur.slot) ?? 0) + 1);
    }
  });
  closeBySlot.forEach((n, slot) => {
    warnings.push(`${n} ${slot}${n === 1 ? '' : 's'} repeat within ${MIN_REPEAT_GAP_DAYS} days because there aren't enough ${slot} recipes. Save a few more to mix it up.`);
  });
  const labels: Record<string, string> = { calories: 'calorie', protein: 'protein', fiber: 'fiber', carbs: 'carb', fat: 'fat' };
  const asked: Record<string, number | null> = {
    calories: goals.daily_calories, protein: goals.protein_goal, fiber: goals.fiber_goal,
    carbs: goals.carbs_limit, fat: goals.fat_limit,
  };
  for (const key of Object.keys(asked)) {
    if (asked[key] && !(usable as Record<string, number | null>)[key]) {
      warnings.push(`Most of your recipes don't have ${labels[key]} info yet, so that goal isn't used.`);
    }
  }

  if (goals.budget_amount && !Array.from(ctx.ingredientPrices.values()).length) {
    warnings.push('No recent store prices are available for cost-aware planning. Simmer will favor ingredient reuse instead.');
  }
  const cost = scorer.cost();
  const estimate = cost.total + cost.unpriced_estimate;
  if (goals.budget_amount && cost.priced_ingredients > 0 && estimate > goals.budget_amount * 1.05) {
    suggestStaples = true;
    const n = cost.unpriced_ingredients;
    const guessed = n
      ? ` (including about $${Math.round(cost.unpriced_estimate)} guessed for ${n} item${n === 1 ? '' : 's'} without a store price)`
      : '';
    warnings.push(
      `Groceries for this plan come to about $${Math.round(estimate)}${guessed}, over your $${Math.round(goals.budget_amount)} budget. ` +
      `It's the cheapest mix your cookbook allows without repeating meals within ${MIN_REPEAT_GAP_DAYS} days.`
    );
  }

  return { meals: withReasons(sortMeals(meals), goals, ctx), warnings, suggestStaples };
}

export function sortMeals(meals: PlanMeal[]) {
  return [...meals].sort((a, b) => a.date.localeCompare(b.date) || SLOTS.indexOf(a.slot) - SLOTS.indexOf(b.slot));
}

/** Best replacements for one slot, given the rest of the plan. */
export function alternatives(
  meals: PlanMeal[], target: { date: string; slot: Slot }, goals: PlannerGoals, ctx: PlannerContext, limit = 12
) {
  const usable = usableGoals(goals, ctx);
  const rest = meals.filter((m) => !(m.date === target.date && m.slot === target.slot));
  const scored = candidatesFor(target.slot, ctx).map((r) => ({
    recipe: r,
    score: score([...rest, { date: target.date, slot: target.slot, recipe_id: r.id, servings: goals.servings }], goals, ctx, usable),
  }));
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, limit).map((s) => s.recipe.id);
}

// ---------- Explaining the plan ----------

const MAX_REASONS = 2;

const displayName = (ctx: PlannerContext, key: string) => ctx.displayNames?.get(key) ?? key;

/** Shopping block for an ingredient: the 7-day week, or the whole plan for long-life staples. */
function shoppingBlock(goals: PlannerGoals, ctx: PlannerContext, meal: PlanMeal, ingredient: string) {
  return ctx.longLife?.has(ingredient) ? 'plan' : String(Math.floor(daysBetween(goals.start_date, meal.date) / 7));
}

/** What the plan rescues, shares and saves, worked out the same way PlanScorer counts it. */
function wasteReport(meals: PlanMeal[], goals: PlannerGoals, ctx: PlannerContext) {
  const expiring = ctx.expiringSoon;
  const perishables = ctx.perishables ?? EMPTY_SET;
  const onSale = ctx.onSale ?? EMPTY_SET;

  // How many new meals buy each perishable, per shopping block.
  const buyCounts = new Map<string, number>();
  for (const meal of meals) {
    if (meal.existing_id) continue;
    for (const ing of ctx.recipes.get(meal.recipe_id)?.ingredients ?? []) {
      if (ctx.onHand.has(ing) || !perishables.has(ing)) continue;
      const k = `${shoppingBlock(goals, ctx, meal, ing)}|${ing}`;
      buyCounts.set(k, (buyCounts.get(k) ?? 0) + 1);
    }
  }

  const expiringUsed = new Set<string>();
  const shared = new Set<string>();
  const pantryProducts = new Set<string>();
  let pantrySavings = 0;
  const reasons: string[][] = meals.map((meal) => {
    const r = ctx.recipes.get(meal.recipe_id);
    if (!r) return [];
    const out: string[] = [];
    let rescued: string | null = null;
    let sharedName: string | null = null;
    let sale = false;
    for (const ing of r.ingredients) {
      const item = expiring?.get(ing);
      if (item && meal.date <= item.expiresOn) {
        expiringUsed.add(item.name);
        rescued ??= item.name;
      }
      if (meal.existing_id) continue;
      if (ctx.onHand.has(ing)) {
        // Already in the kitchen: what it would have cost, once per product per block.
        const price = shoppingTerm(ing) ? ctx.ingredientPrices.get(ing) : undefined;
        const k = price && `${shoppingBlock(goals, ctx, meal, ing)}|${price.productId}`;
        if (price && k && !pantryProducts.has(k)) {
          pantryProducts.add(k);
          pantrySavings += price.price;
        }
        continue;
      }
      if (onSale.has(ing)) sale = true;
      if ((buyCounts.get(`${shoppingBlock(goals, ctx, meal, ing)}|${ing}`) ?? 0) >= 2) {
        shared.add(displayName(ctx, ing));
        sharedName ??= displayName(ctx, ing);
      }
    }
    if (rescued) out.push(`Uses expiring ${rescued}`);
    if (sharedName) out.push(`Shares ${sharedName}`);
    if (sale) out.push('On sale');
    return out.slice(0, MAX_REASONS);
  });

  return {
    reasons,
    expiring_items_used: [...expiringUsed],
    shared_perishables: [...shared],
    pantry_savings_estimate: Math.round(pantrySavings * 100) / 100,
  };
}

/** The meals with their reasons attached (a copy; any reasons passed in are replaced). */
export function withReasons(meals: PlanMeal[], goals: PlannerGoals, ctx: PlannerContext): PlanMeal[] {
  const { reasons } = wasteReport(meals, goals, ctx);
  return meals.map((meal, i) => {
    const { reasons: _old, ...rest } = meal;
    return reasons[i].length ? { ...rest, reasons: reasons[i] } : rest;
  });
}

export interface PlanSummary {
  days: DayTotals[];
  avg_calories: number;
  avg_protein: number;
  avg_fiber: number;
  avg_carbs: number;
  avg_fat: number;
  calorie_target: number | null;
  days_on_target: number;
  planned_days: number;
  items_to_buy: number;
  distinct_recipes: number;
  estimated_grocery_cost: number;
  priced_ingredients: number;
  unpriced_ingredients: number;
  estimated_unpriced_cost: number;
  used_goals: Usable;
  /** Expiring pantry items the plan uses before they go off. */
  expiring_items_used: string[];
  /** Perishables bought for the plan that go into 2+ meals in the same week. */
  shared_perishables: string[];
  /** Known prices (store or receipt) of what the plan uses from the pantry instead of buying. */
  pantry_savings_estimate: number;
  price_source: PriceSource;
}

/** Summary numbers for the review screen. */
export function summarize(meals: PlanMeal[], goals: PlannerGoals, ctx: PlannerContext): PlanSummary {
  const usable = usableGoals(goals, ctx);
  const days = dayTotals(meals, goals, ctx, usable);
  const plannedDates = new Set(meals.map((m) => m.date));
  const plannedDays = days.filter((d) => plannedDates.has(d.date));
  const groceryCost = estimatePlanCost(meals, goals, ctx);
  const waste = wasteReport(meals, goals, ctx);
  const avg = (key: keyof Pick<DayTotals, 'calories' | 'protein' | 'fiber' | 'carbs' | 'fat'>) =>
    plannedDays.length ? Math.round(plannedDays.reduce((s, d) => s + d[key], 0) / plannedDays.length) : 0;
  return {
    days: days.map((d) => ({ ...d, calories: Math.round(d.calories), protein: Math.round(d.protein) })),
    avg_calories: avg('calories'),
    avg_protein: avg('protein'),
    avg_fiber: avg('fiber'),
    avg_carbs: avg('carbs'),
    avg_fat: avg('fat'),
    calorie_target: plannedDays[0]?.target ?? null,
    days_on_target: plannedDays.filter((d) => d.target && Math.abs(d.calories - d.target) / d.target <= 0.1).length,
    planned_days: plannedDays.length,
    items_to_buy: itemsToBuy(meals, goals, ctx),
    distinct_recipes: new Set(meals.map((m) => m.recipe_id)).size,
    estimated_grocery_cost: groceryCost.total,
    priced_ingredients: groceryCost.priced_ingredients,
    unpriced_ingredients: groceryCost.unpriced_ingredients,
    estimated_unpriced_cost: groceryCost.unpriced_estimate,
    used_goals: usable,
    expiring_items_used: waste.expiring_items_used,
    shared_perishables: waste.shared_perishables,
    pantry_savings_estimate: waste.pantry_savings_estimate,
    price_source: ctx.priceSource ?? (ctx.ingredientPrices.size ? 'store' : 'none'),
  };
}

export function recipeCard(r: RecipeInfo) {
  return {
    id: r.id,
    name: r.name,
    category: r.category,
    image_url: r.image_url,
    calories: r.calories,
    protein: r.protein,
    fiber: r.fiber,
    total_time: r.total_time,
    is_favorite: r.is_favorite,
    pantry_share: Math.round(r.pantryShare * 100) / 100,
    estimated_cost: r.estimatedCost,
    priced_ingredients: r.pricedIngredients,
    unpriced_ingredients: r.unpricedIngredients,
  };
}
