// Zero-waste planning: rescue expiring pantry items, share bought
// perishables across the week, favor sales, and price plans from the
// household's own receipts when no store prices are set up.
import { describe, expect, it } from 'vitest';
import pool from '../src/config/database';
import {
  generatePlan,
  loadContext,
  PlanMeal,
  PlannerContext,
  PlannerGoals,
  PlanScorer,
  RecipeInfo,
  score,
  Slot,
  summarize,
  usableGoals,
} from '../src/services/mealPlanner';
import { recordPriceObservations } from '../src/services/priceLedger';
import { signUp, TestUser } from './helpers';

const recipe = (id: number, name: string, ingredients: string[]): RecipeInfo => ({
  id,
  name,
  category: 'Dinner',
  servings: 2,
  calories: 600,
  protein: 30,
  carbs: 50,
  fat: 20,
  fiber: 5,
  image_url: null,
  is_favorite: false,
  total_time: 30,
  ingredients,
  pantryShare: 0,
  estimatedCost: null,
  unpricedIngredients: 0,
  pricedIngredients: 0,
});

const week: PlannerGoals = {
  start_date: '2026-12-01',
  period_days: 7,
  daily_calories: null,
  protein_goal: null,
  fiber_goal: null,
  carbs_limit: null,
  fat_limit: null,
  meal_slots: ['dinner'],
  servings: 2,
  budget_amount: null,
};

const dinner = (date: string, recipe_id: number, extra: Partial<PlanMeal> = {}): PlanMeal =>
  ({ date, slot: 'dinner', recipe_id, servings: 2, ...extra });

describe('expiring pantry items', () => {
  // Eight look-alike dinners, each with one pantry item and one thing to buy.
  // Only the frittata's pantry item (spinach) is about to go off.
  const ctx = (): PlannerContext => {
    const recipes = new Map<number, RecipeInfo>();
    recipes.set(1, recipe(1, 'Spinach frittata', ['spinach', 'eggs']));
    for (let id = 2; id <= 8; id++) recipes.set(id, recipe(id, `Dinner ${id}`, [`pantry${id}`, `fresh${id}`]));
    return {
      recipes,
      onHand: new Set(['spinach', ...Array.from({ length: 7 }, (_, i) => `pantry${i + 2}`)]),
      ingredientPrices: new Map(),
      recentlyCooked: new Set(),
      existing: [],
      expiringSoon: new Map([['spinach', { expiresOn: '2026-12-03', daysUntilExpiry: 2, name: 'spinach' }]]),
    };
  };

  it('schedules the meal using an item expiring in 2 days before it expires, never after', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const c = ctx();
      const plan = generatePlan(week, c, { seed });
      const frittatas = plan.meals.filter((m) => m.recipe_id === 1);
      expect(frittatas.length).toBeGreaterThan(0);
      for (const m of frittatas) expect(m.date <= '2026-12-03').toBe(true);
      expect(frittatas[0].reasons).toContain('Uses expiring spinach');
      expect(summarize(plan.meals, week, c).expiring_items_used).toEqual(['spinach']);
      // Look-alike dinners get no reason.
      expect(plan.meals.filter((m) => m.recipe_id !== 1).every((m) => !m.reasons)).toBe(true);
    }
  });

  it('rewards using it early, and nothing once it has expired', () => {
    const c = ctx();
    const usable = usableGoals(week, c);
    const planWith = (date: string) => score([dinner(date, 1)], week, c, usable);
    expect(planWith('2026-12-01')).toBeLessThan(planWith('2026-12-03'));
    expect(planWith('2026-12-03')).toBeLessThan(planWith('2026-12-04'));
    // After it expires the frittata is just another dinner.
    const after = summarize([dinner('2026-12-05', 1)], week, c);
    expect(after.expiring_items_used).toEqual([]);
  });

  it('gives the urgency reward once, however many meals use the item', () => {
    const c = ctx();
    const usable = usableGoals(week, c);
    const one = score([dinner('2026-12-01', 1)], week, c, usable);
    const none = score([dinner('2026-12-01', 2)], week, c, usable);
    // 1.2 base + (5 - 2) * 0.25 urgency.
    expect(none - one).toBeCloseTo(1.95, 6);
  });
});

describe('perishable sharing', () => {
  const ctx = (): PlannerContext => ({
    recipes: new Map([
      [1, recipe(1, 'Fish tacos', ['tortillas', 'cilantro'])],
      [2, recipe(2, 'Cilantro lime rice bowl', ['rice', 'cilantro'])],
      [3, recipe(3, 'Pesto pasta', ['pasta', 'basil'])],
      [4, recipe(4, 'Garden salad', ['bread', 'lettuce'])],
    ]),
    onHand: new Set(),
    ingredientPrices: new Map(),
    recentlyCooked: new Set(),
    existing: [],
    perishables: new Set(['cilantro', 'basil', 'lettuce']),
    displayNames: new Map([['cilantro', 'cilantro'], ['basil', 'basil'], ['lettuce', 'lettuce']]),
  });
  const twoDays: PlannerGoals = { ...week, period_days: 2 };

  it('pairs a meal with one that uses up the same fresh herb', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const c = ctx();
      const plan = generatePlan(twoDays, c, { seed, pinned: [dinner('2026-12-01', 1)] });
      expect(plan.meals.map((m) => m.recipe_id)).toEqual([1, 2]);
      expect(plan.meals[1].reasons).toEqual(['Shares cilantro']);
      expect(summarize(plan.meals, twoDays, c).shared_perishables).toEqual(['cilantro']);
    }
  });

  it("doesn't count sharing across shopping weeks", () => {
    const c = ctx();
    const g: PlannerGoals = { ...week, period_days: 14 };
    const s = summarize([dinner('2026-12-01', 1), dinner('2026-12-09', 2)], g, c);
    expect(s.shared_perishables).toEqual([]);
  });

  it('marks meals using a sale ingredient', () => {
    const c = { ...ctx(), onSale: new Set(['rice']) };
    const [meal] = generatePlan({ ...week, period_days: 1 }, c, { seed: 1, pinned: [dinner('2026-12-01', 2)] }).meals;
    expect(meal.reasons).toEqual(['On sale']);
  });
});

// Seeded so failures reproduce.
function rng(seed: number) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
}

describe('PlanScorer symmetry with waste terms', () => {
  function wasteCookbook(): PlannerContext {
    const rand = rng(11);
    const names = Array.from({ length: 40 }, (_, i) => `ingredient${i}`);
    const recipes = new Map<number, RecipeInfo>();
    for (let id = 1; id <= 40; id++) {
      const ings = new Set<string>();
      while (ings.size < 5) ings.add(names[Math.floor(rand() * names.length)]);
      recipes.set(id, {
        ...recipe(id, `Recipe ${id}`, [...ings]),
        category: ['Breakfast', 'Lunch', 'Dinner'][id % 3],
        calories: 300 + Math.floor(rand() * 500),
      });
    }
    const expiringSoon = new Map<string, { expiresOn: string; daysUntilExpiry: number; name: string }>();
    for (let i = 0; i < 6; i++) {
      expiringSoon.set(names[i], { expiresOn: `2026-12-${String(2 + i * 4).padStart(2, '0')}`, daysUntilExpiry: 1 + i * 4, name: names[i] });
    }
    return {
      recipes,
      onHand: new Set(names.slice(0, 8)),
      // One price per product, as in real data (the cost total keeps the first price it sees).
      ingredientPrices: new Map(names.slice(4, 30).map((n, i) => [n, { productId: `p${i % 20}`, price: 1 + ((i % 20) % 7) }])),
      recentlyCooked: new Set([2]),
      existing: [],
      longLife: new Set(names.slice(30, 33)),
      expiringSoon,
      perishables: new Set(names.slice(8, 24)),
      onSale: new Set(names.slice(16, 28)),
    };
  }
  const g: PlannerGoals = {
    ...week, period_days: 30, daily_calories: 2000, meal_slots: ['breakfast', 'lunch', 'dinner'], budget_amount: 150,
  };

  it('returns to the same total after adding and removing any meal', () => {
    const ctx = wasteCookbook();
    const usable = usableGoals(g, ctx);
    const rand = rng(5);
    const slots: Slot[] = ['breakfast', 'lunch', 'dinner'];
    const ids = [...ctx.recipes.keys()];
    const randomMeal = (): PlanMeal => ({
      date: `2026-12-${String(1 + Math.floor(rand() * 30)).padStart(2, '0')}`,
      slot: slots[Math.floor(rand() * 3)],
      recipe_id: ids[Math.floor(rand() * ids.length)],
      servings: 2,
      ...(rand() < 0.1 ? { existing_id: 1 } : {}),
    });
    const meals = Array.from({ length: 50 }, randomMeal);
    const scorer = new PlanScorer(g, ctx, usable).addAll(meals);
    const base = scorer.total();
    for (let i = 0; i < 200; i++) {
      const m = randomMeal();
      scorer.add(m);
      scorer.remove(m);
      expect(scorer.total()).toBeCloseTo(base, 9);
    }
    for (let step = 0; step < 300; step++) {
      const i = Math.floor(rand() * meals.length);
      scorer.remove(meals[i]);
      meals[i] = randomMeal();
      scorer.add(meals[i]);
      if (step % 20 === 0) expect(scorer.total()).toBeCloseTo(score(meals, g, ctx, usable), 9);
    }
    for (const m of [...meals]) scorer.remove(m);
    expect(scorer.total()).toBeCloseTo(new PlanScorer(g, ctx, usable).total(), 9);
  });
});

describe('receipt ledger pricing', () => {
  const dayFromToday = async (days: number) =>
    (await pool.query("SELECT to_char(CURRENT_DATE + $1::int, 'YYYY-MM-DD') AS d", [days])).rows[0].d as string;

  async function pantryLot(user: TestUser, name: string, extra: Record<string, unknown> = {}) {
    const ing = await user.api.post('/api/ingredients').send({ name });
    expect(ing.status).toBe(201);
    const lot = await user.api.post('/api/pantry').send({ ingredient_id: ing.body.id, quantity: 1, unit: 'unit', ...extra });
    expect(lot.status).toBe(201);
  }

  it('prices a plan from receipts when no store is set up', async () => {
    const user = await signUp();
    const start = await dayFromToday(0);
    const tomorrow = await dayFromToday(1);
    await pantryLot(user, 'spaghetti');
    await pantryLot(user, 'spinach', { expiration_date: tomorrow, storage_location: 'fridge' });
    const created = await user.api.post('/api/recipes').send({
      name: 'Spinach spaghetti',
      servings: 2,
      category: 'Dinner',
      instructions: 'Cook.',
      ingredients: [
        { name: 'spaghetti', quantity: 200, unit: 'gram' },
        { name: 'spinach', quantity: 2, unit: 'cup' },
        { name: 'olive oil', quantity: 2, unit: 'tablespoon' },
      ],
    });
    expect(created.status).toBe(201);

    const client = await pool.connect();
    try {
      await recordPriceObservations(client, user.householdId, [
        { name: 'Spaghetti', store_name: 'Corner Market', price: 1.99 },
        { name: 'Spinach', store_name: 'Corner Market', price: 3.49 },
        { name: 'Olive Oil', store_name: 'Corner Market', price: 7.99 },
      ]);
    } finally {
      client.release();
    }

    const ctx = await loadContext(user.householdId, start, await dayFromToday(6));
    expect(ctx.priceSource).toBe('receipt');
    expect(ctx.ingredientPrices.get('olive oil')).toEqual({ productId: 'receipt:olive oil', price: 7.99 });
    expect(ctx.expiringSoon?.get('spinach')).toMatchObject({ expiresOn: tomorrow, daysUntilExpiry: 1 });
    expect(ctx.perishables?.has('spinach')).toBe(true);

    const res = await user.api.post('/api/planner/generate').send({
      goals: { start_date: start, period_days: 7, meal_slots: ['dinner'], servings: 2 },
      seed: 1,
    });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      price_source: 'receipt',
      estimated_grocery_cost: 7.99,
      pantry_savings_estimate: 5.48,
      expiring_items_used: ['spinach'],
    });
    expect(res.body.meals[0].reasons).toEqual(['Uses expiring spinach']);

    // Reasons sent back in are ignored and worked out again.
    const evaluated = await user.api.post('/api/planner/evaluate').send({
      goals: { start_date: start, period_days: 7, meal_slots: ['dinner'], servings: 2 },
      meals: res.body.meals.map((m: PlanMeal) => ({ ...m, reasons: ['Made up'] })),
    });
    expect(evaluated.status).toBe(200);
    expect(evaluated.body.meals[0].reasons).toEqual(['Uses expiring spinach']);
    expect(evaluated.body.meals.at(-1).reasons).toBeUndefined();
  });

  it('says there are no prices when neither a store nor receipts have any', async () => {
    const user = await signUp();
    const start = await dayFromToday(0);
    await user.api.post('/api/recipes').send({
      name: 'Plain rice', servings: 2, category: 'Dinner', instructions: 'Cook.',
      ingredients: [{ name: 'rice', quantity: 1, unit: 'cup' }],
    });
    const res = await user.api.post('/api/planner/generate').send({
      goals: { start_date: start, period_days: 7, meal_slots: ['dinner'] }, seed: 1,
    });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ price_source: 'none', pantry_savings_estimate: 0 });
  });
});
