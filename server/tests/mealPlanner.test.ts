import { describe, expect, it } from 'vitest';
import {
  estimatePlanCost,
  fallbackPrice,
  generatePlan,
  itemsToBuy,
  MIN_REPEAT_GAP_DAYS,
  PlanMeal,
  PlannerContext,
  PlannerGoals,
  PlanScorer,
  RecipeInfo,
  score,
  Slot,
  usableGoals,
} from '../src/services/mealPlanner';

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

const goals: PlannerGoals = {
  start_date: '2026-11-29',
  period_days: 7,
  daily_calories: null,
  protein_goal: null,
  fiber_goal: null,
  carbs_limit: null,
  fat_limit: null,
  meal_slots: ['dinner'],
  servings: 2,
  budget_amount: 100,
};

describe('meal planner price estimates', () => {
  it('counts shared products once per shopping week and ignores pantry items', () => {
    const ctx: PlannerContext = {
      recipes: new Map([
        [1, recipe(1, 'Pasta', ['pasta', 'olive oil'])],
        [2, recipe(2, 'Salad', ['olive oil', 'greens'])],
      ]),
      onHand: new Set(['pasta']),
      ingredientPrices: new Map([
        ['olive oil', { productId: 'oil', price: 6 }],
        ['greens', { productId: 'oil', price: 6 }],
      ]),
      recentlyCooked: new Set(),
      existing: [],
    };

    expect(estimatePlanCost([
      { date: '2026-11-29', slot: 'dinner', recipe_id: 1, servings: 2 },
      { date: '2026-11-30', slot: 'dinner', recipe_id: 2, servings: 2 },
    ], goals, ctx)).toEqual({
      total: 6,
      priced_ingredients: 2,
      unpriced_ingredients: 0,
      unpriced_estimate: 0,
    });
  });

  it('favors lower-cost recipes when a budget and recent price data are available', () => {
    const ctx: PlannerContext = {
      recipes: new Map([
        [1, recipe(1, 'Expensive shrimp', ['shrimp'])],
        [2, recipe(2, 'Budget lentils', ['lentils'])],
      ]),
      onHand: new Set(),
      ingredientPrices: new Map([
        ['shrimp', { productId: 'shrimp', price: 20 }],
        ['lentils', { productId: 'lentils', price: 2 }],
      ]),
      recentlyCooked: new Set(),
      existing: [],
    };

    const plan = generatePlan(goals, ctx, { seed: 1 });
    expect(ctx.recipes.get(plan.meals[0].recipe_id)?.name).toBe('Budget lentils');
  });
});

// Seeded so failures reproduce.
function rng(seed: number) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
}

const CATEGORIES = ['Breakfast', 'Lunch', 'Dinner', 'Dinner', 'Soups & Stews'];

function bigCookbook(n: number, seed = 7): PlannerContext {
  const rand = rng(seed);
  const names = Array.from({ length: 60 }, (_, i) => `ingredient${i}`);
  const recipes = new Map<number, RecipeInfo>();
  for (let id = 1; id <= n; id++) {
    const ings = new Set<string>();
    while (ings.size < 6) ings.add(names[Math.floor(rand() * names.length)]);
    recipes.set(id, {
      ...recipe(id, `Recipe ${id}`, [...ings]),
      category: CATEGORIES[id % CATEGORIES.length],
      calories: 300 + Math.floor(rand() * 500),
      protein: 10 + Math.floor(rand() * 30),
      fiber: Math.floor(rand() * 12),
      is_favorite: rand() < 0.1,
      pantryShare: rand() * 0.5,
    });
  }
  return {
    recipes,
    onHand: new Set(['ingredient0', 'ingredient1']),
    ingredientPrices: new Map(names.slice(0, 50).map((name, i) => [name, { productId: `p${i % 45}`, price: 1 + (i % 9) }])),
    recentlyCooked: new Set([3, 8]),
    existing: [],
    longLife: new Set(['ingredient2', 'ingredient3', 'ingredient4']),
  };
}

const monthGoals = (budget: number | null, slots: Slot[] = ['breakfast', 'lunch', 'dinner']): PlannerGoals => ({
  ...goals,
  start_date: '2026-12-01',
  period_days: 30,
  daily_calories: 2000,
  protein_goal: 90,
  meal_slots: slots,
  budget_amount: budget,
});

describe('incremental plan scoring', () => {
  it('matches a fresh score through any sequence of adds and removes', () => {
    const ctx = bigCookbook(40);
    const g = monthGoals(150);
    const usable = usableGoals(g, ctx);
    const rand = rng(3);
    const ids = [...ctx.recipes.keys()];
    const slots: Slot[] = ['breakfast', 'lunch', 'dinner'];
    const randomMeal = (): PlanMeal => ({
      date: `2026-12-${String(1 + Math.floor(rand() * 30)).padStart(2, '0')}`,
      slot: slots[Math.floor(rand() * 3)],
      recipe_id: ids[Math.floor(rand() * ids.length)],
      servings: 2,
      ...(rand() < 0.1 ? { existing_id: 1 } : {}),
    });
    const meals = Array.from({ length: 60 }, randomMeal);
    const scorer = new PlanScorer(g, ctx, usable).addAll(meals);
    for (let step = 0; step < 300; step++) {
      const i = Math.floor(rand() * meals.length);
      scorer.remove(meals[i]);
      meals[i] = randomMeal();
      scorer.add(meals[i]);
      if (step % 25 === 0) expect(scorer.total()).toBeCloseTo(score(meals, g, ctx, usable), 6);
    }
    expect(scorer.cost()).toEqual(estimatePlanCost(meals, g, ctx));
    expect(scorer.items).toBe(itemsToBuy(meals, g, ctx));
  });

  it('plans a month of three meals a day on a budget in a few seconds', () => {
    const ctx = bigCookbook(120);
    const started = Date.now();
    const plan = generatePlan(monthGoals(200), ctx, { seed: 1 });
    expect(plan.meals).toHaveLength(90);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('long-life staples', () => {
  it('buys a long-life staple once per plan but fresh food every week', () => {
    const ctx: PlannerContext = {
      recipes: new Map([[1, recipe(1, 'Rice and greens', ['rice', 'greens'])]]),
      onHand: new Set(),
      ingredientPrices: new Map([
        ['rice', { productId: 'rice', price: 4 }],
        ['greens', { productId: 'greens', price: 3 }],
      ]),
      recentlyCooked: new Set(),
      existing: [],
      longLife: new Set(['rice']),
    };
    const g = { ...goals, start_date: '2026-12-01', period_days: 21 };
    const meals: PlanMeal[] = ['2026-12-01', '2026-12-09', '2026-12-17'].map((date) => ({ date, slot: 'dinner', recipe_id: 1, servings: 2 }));
    // 3 weeks: rice once ($4) + greens three times ($9).
    expect(estimatePlanCost(meals, g, ctx)).toEqual({ total: 13, priced_ingredients: 4, unpriced_ingredients: 0, unpriced_estimate: 0 });
    expect(itemsToBuy(meals, g, ctx)).toBe(4);
  });
});

describe('variety and budget warnings', () => {
  const dinners = (n: number, price: number) => {
    const recipes = new Map<number, RecipeInfo>();
    for (let id = 1; id <= n; id++) recipes.set(id, recipe(id, `Dinner ${id}`, [`food${id}`]));
    return {
      recipes,
      onHand: new Set<string>(),
      ingredientPrices: new Map([...recipes.values()].map((r) => [r.ingredients[0], { productId: r.ingredients[0], price }])),
      recentlyCooked: new Set<number>(),
      existing: [],
    } as PlannerContext;
  };
  const week = (budget: number | null): PlannerGoals => ({ ...goals, start_date: '2026-12-01', period_days: 7, budget_amount: budget });

  it(`doesn't repeat a dinner within ${MIN_REPEAT_GAP_DAYS} days when it has enough recipes, even on a tight budget`, () => {
    const ctx = dinners(6, 5);
    // Cheapest possible would be one recipe all week; the variety rule wins.
    const plan = generatePlan(week(10), ctx, { seed: 2 });
    const byRecipe = new Map<number, string[]>();
    for (const m of plan.meals) byRecipe.set(m.recipe_id, [...(byRecipe.get(m.recipe_id) ?? []), m.date]);
    for (const dates of byRecipe.values()) {
      for (let i = 1; i < dates.length; i++) {
        expect((Date.parse(dates[i]) - Date.parse(dates[i - 1])) / 864e5).toBeGreaterThanOrEqual(MIN_REPEAT_GAP_DAYS);
      }
    }
    expect(plan.warnings.some((w) => w.includes('repeat within'))).toBe(false);
  });

  it('says when meals must repeat and when the budget is out of reach', () => {
    // Two $5 dinners: the cheapest week costs $10 against a $6 budget.
    const plan = generatePlan(week(6), dinners(2, 5), { seed: 2 });
    expect(plan.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/dinners repeat within 4 days because there aren't enough dinner recipes/),
      expect.stringMatching(/come to about \$10, over your \$6 budget/),
    ]));
    expect(plan.suggestStaples).toBe(true);
  });

  it('suggests staples for a thin pool but not for a roomy, affordable one', () => {
    expect(generatePlan(week(null), dinners(3, 5), { seed: 1 }).suggestStaples).toBe(true);
    expect(generatePlan(week(500), dinners(12, 5), { seed: 1 }).suggestStaples).toBe(false);
  });
});

describe('unpriced ingredients', () => {
  const pricedCtx = (): PlannerContext => ({
    recipes: new Map([
      // Half priced: $2 of known prices, plus two items with no store price.
      [1, recipe(1, 'Half-priced dinner', ['flour', 'saffron', 'truffle oil'])],
      // Fully priced, $5 in all.
      [2, recipe(2, 'Fully priced dinner', ['beans', 'rice'])],
    ]),
    onHand: new Set(),
    ingredientPrices: new Map([
      ['flour', { productId: 'flour', price: 2 }],
      ['beans', { productId: 'beans', price: 2 }],
      ['rice', { productId: 'rice', price: 3 }],
      ['lemons', { productId: 'lemons', price: 6 }],
    ]),
    recentlyCooked: new Set(),
    existing: [],
  });

  it('prices unknown items at the median known product price', () => {
    const ctx = pricedCtx();
    expect(fallbackPrice(ctx)).toBe(2.5);
    const g = { ...goals, start_date: '2026-12-01', period_days: 7 };
    const meals: PlanMeal[] = [{ date: '2026-12-01', slot: 'dinner', recipe_id: 1, servings: 2 }];
    // Known prices still add up to $2; the two unpriced items are a separate $5 guess.
    expect(estimatePlanCost(meals, g, ctx)).toEqual({
      total: 2, priced_ingredients: 1, unpriced_ingredients: 2, unpriced_estimate: 5,
    });
  });

  it("doesn't treat a half-priced recipe as cheap under a budget", () => {
    const g: PlannerGoals = { ...goals, start_date: '2026-12-01', period_days: 1, budget_amount: 10 };
    const plan = generatePlan(g, pricedCtx(), { seed: 1 });
    // $2 known + ~$5 guessed = ~$7, so the fully priced $5 recipe wins.
    expect(plan.meals.map((m) => m.recipe_id)).toEqual([2]);
  });

  it('includes guessed prices when saying the budget is out of reach', () => {
    const g: PlannerGoals = { ...goals, start_date: '2026-12-01', period_days: 1, budget_amount: 3 };
    const ctx = pricedCtx();
    ctx.recipes.delete(2);
    const plan = generatePlan(g, ctx, { seed: 1 });
    expect(plan.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/about \$7 \(including about \$5 guessed for 2 items without a store price\), over your \$3 budget/),
    ]));
  });
});
