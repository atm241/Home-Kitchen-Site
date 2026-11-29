import { describe, it, expect } from 'vitest';
import { signUp } from './helpers';
import { BUDGET_STAPLES } from '../src/data/budgetStaples';
import { getShelfLifeDays } from '../src/services/shelfLife';

describe('budget staples pack', () => {
  it('adds the pack once, as ordinary recipes in this household only', async () => {
    const user = await signUp();
    const other = await signUp();

    const first = await user.api.post('/api/recipes/staples-pack');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ added: BUDGET_STAPLES.length, skipped: 0 });

    const again = await user.api.post('/api/recipes/staples-pack');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ added: 0, skipped: BUDGET_STAPLES.length });

    const recipes = (await user.api.get('/api/recipes')).body as Array<{ name: string; category: string; source_platform: string }>;
    expect(recipes.filter((r) => r.source_platform === 'simmer')).toHaveLength(BUDGET_STAPLES.length);
    expect(recipes.filter((r) => r.category === 'Breakfast').length).toBeGreaterThanOrEqual(5);
    expect((await other.api.get('/api/recipes')).body).toHaveLength(0);

    const detail = await user.api.get(`/api/recipes/${first.body.recipe_ids[0]}`);
    expect(detail.body.ingredients.length).toBeGreaterThan(2);
    expect(detail.body.instructions.split('\n').length).toBeGreaterThan(2);
    expect(detail.body.source_url).toBeNull();
  });

  it('fills breakfasts in a plan and stops being suggested once added', async () => {
    const user = await signUp();
    const goals = { start_date: '2026-12-01', period_days: 7, meal_slots: ['breakfast', 'dinner'], servings: 2 };

    await user.api.post('/api/recipes').send({ name: 'Only dinner', category: 'Dinner', servings: 2, instructions: 'Cook.' });
    const before = await user.api.post('/api/planner/generate').send({ goals, seed: 1 });
    expect(before.status).toBe(200);
    expect(before.body.suggest_staples).toBe(true);
    expect(before.body.meals.filter((m: { slot: string }) => m.slot === 'breakfast')).toHaveLength(0);

    await user.api.post('/api/recipes/staples-pack');
    const after = await user.api.post('/api/planner/generate').send({ goals, seed: 1 });
    expect(after.body.meals.filter((m: { slot: string }) => m.slot === 'breakfast')).toHaveLength(7);
    expect(after.body.suggest_staples).toBe(false);
  });
});

describe('dry goods shelf life', () => {
  it('treats dried beans as long-life whatever category they land in, and tortillas as short', async () => {
    expect(await getShelfLifeDays('dried black beans', 'Proteins')).toBe(365);
    expect(await getShelfLifeDays('red lentils', 'Grains & Pasta')).toBe(365);
    expect(await getShelfLifeDays('flour tortillas', 'Grains & Pasta')).toBe(14);
  });
});
