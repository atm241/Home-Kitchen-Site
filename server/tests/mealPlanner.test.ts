import { describe, expect, it } from 'vitest';
import {
  estimatePlanCost,
  generatePlan,
  PlannerContext,
  PlannerGoals,
  RecipeInfo,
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
