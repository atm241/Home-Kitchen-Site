import { describe, it, expect } from 'vitest';
import pool from '../src/config/database';
import { signUp, TestUser } from './helpers';

// Frozen food is a flag on a pantry row: it counts as on hand for grocery
// generation, stays out of "use it up", and scheduled meals that use it get a
// reminder to move it to the fridge thaw_lead_days ahead.

async function chickenRecipe(user: TestUser, servings = 2) {
  const recipe = await user.api.post('/api/recipes').send({
    name: 'Chicken and Rice',
    servings,
    instructions: 'Cook.',
    ingredients: [
      { name: 'chicken breasts', quantity: 4, unit: 'count' },
      { name: 'rice', quantity: 1, unit: 'cup' },
    ],
  });
  expect(recipe.status).toBe(201);
  const details = await user.api.get(`/api/recipes/${recipe.body.id}`);
  const chicken = details.body.ingredients.find((i: { name: string }) => i.name === 'chicken breasts');
  return { recipeId: recipe.body.id as number, chickenId: chicken.ingredient_id as number };
}

async function freeze(user: TestUser, ingredientId: number, quantity: number, unit = 'count', lead = 1) {
  const res = await user.api.post('/api/pantry').send({
    ingredient_id: ingredientId, quantity, unit, is_frozen: true, frozen_on: '2026-11-10', thaw_lead_days: lead,
  });
  expect(res.status).toBe(201);
  return res.body as { id: number; is_frozen: boolean; frozen_on: string; thaw_lead_days: number };
}

async function schedule(user: TestUser, recipeId: number, date: string, servings = 2) {
  const res = await user.api.post('/api/meals').send({ recipe_id: recipeId, meal_date: date, meal_type: 'dinner', servings });
  expect(res.status).toBe(201);
}

describe('frozen pantry items and thaw reminders', () => {
  it('counts frozen stock for grocery generation and reminds before the meal', async () => {
    const user = await signUp();
    const { recipeId, chickenId } = await chickenRecipe(user);
    const item = await freeze(user, chickenId, 4);
    expect(item).toMatchObject({ is_frozen: true, frozen_on: '2026-11-10', thaw_lead_days: 1 });
    await schedule(user, recipeId, '2026-11-18');

    const groceries = await user.api.post('/api/grocery/generate').send({
      week_start_date: '2026-11-16', week_end_date: '2026-11-22',
    });
    expect(groceries.status).toBe(200);
    expect(groceries.body.map((i: { ingredient_name: string }) => i.ingredient_name)).toEqual(['rice']);

    const reminders = await user.api.get('/api/pantry/thaw-reminders?start_date=2026-11-16&end_date=2026-11-22');
    expect(reminders.status).toBe(200);
    expect(reminders.body).toEqual([expect.objectContaining({
      recipe_name: 'Chicken and Rice',
      ingredient_name: 'chicken breasts',
      pantry_id: item.id,
      meal_date: '2026-11-18',
      thaw_date: '2026-11-17',
      quantity_to_thaw: 4,
      enough_in_freezer: true,
    })]);
  });

  it('tracks "enough" across meals and rounds scaled quantities', async () => {
    const user = await signUp();
    const { recipeId, chickenId } = await chickenRecipe(user, 3);
    await freeze(user, chickenId, 5);
    // 4 breasts per 3 servings, cooked for 2 → 2.67 each; two meals need 5.33 of 5.
    await schedule(user, recipeId, '2026-11-18', 2);
    await schedule(user, recipeId, '2026-11-20', 2);

    const reminders = (await user.api.get('/api/pantry/thaw-reminders?start_date=2026-11-16&end_date=2026-11-22')).body;
    expect(reminders.map((r: { quantity_to_thaw: number }) => r.quantity_to_thaw)).toEqual([2.67, 2.67]);
    expect(reminders.map((r: { enough_in_freezer: boolean }) => r.enough_in_freezer)).toEqual([true, false]);
  });

  it('marks an item thawed, keeps it on hand, and leaves frozen food out of use-it-up', async () => {
    const user = await signUp();
    const ingredient = await user.api.post('/api/ingredients').send({ name: 'chicken breast', category: 'Meat' });
    const item = await freeze(user, ingredient.body.id, 2);
    // Even with a near expiry date, frozen food isn't "about to go off".
    await pool.query("UPDATE pantry SET expiration_date = CURRENT_DATE + 1 WHERE id = $1", [item.id]);
    const before = await user.api.get('/api/pantry/use-it-up?days=5');
    expect(before.body.expiringItems).toHaveLength(0);

    const thawed = await user.api.post(`/api/pantry/${item.id}/thaw`);
    expect(thawed.status).toBe(200);
    expect(thawed.body).toMatchObject({ is_frozen: false, frozen_on: null, quantity: 2, ingredient_name: 'chicken breast' });
    expect(thawed.body.expiration_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const after = await user.api.get('/api/pantry/use-it-up?days=5');
    expect(after.body.expiringItems).toHaveLength(1);
  });

  it("can't thaw another household's item", async () => {
    const owner = await signUp();
    const stranger = await signUp();
    const ingredient = await owner.api.post('/api/ingredients').send({ name: 'peas' });
    const item = await freeze(owner, ingredient.body.id, 1, 'bag');
    expect((await stranger.api.post(`/api/pantry/${item.id}/thaw`)).status).toBe(404);
    const row = await pool.query('SELECT is_frozen FROM pantry WHERE id = $1', [item.id]);
    expect(row.rows[0].is_frozen).toBe(true);
  });

  it('keeps frozen fields when an update leaves them out, and rejects bad input', async () => {
    const user = await signUp();
    const ingredient = await user.api.post('/api/ingredients').send({ name: 'Frozen berries' });
    const item = await freeze(user, ingredient.body.id, 2, 'cup', 2);

    const updated = await user.api.put(`/api/pantry/${item.id}`).send({ quantity: 3, unit: 'cup' });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ quantity: 3, is_frozen: true, frozen_on: '2026-11-10', thaw_lead_days: 2 });

    for (const bad of [
      { thaw_lead_days: 8 },
      { is_frozen: 'yes' },
      { frozen_on: '2026-02-31' },
      { quantity: 1e9 },
      { expiration_date: 'soon' },
    ]) {
      expect((await user.api.put(`/api/pantry/${item.id}`).send({ quantity: 1, unit: 'cup', ...bad })).status).toBe(400);
    }
    expect((await user.api.get('/api/pantry/thaw-reminders?start_date=2026-01-01&end_date=2026-12-31')).status).toBe(400);
  });
});

describe('input validation', () => {
  it('rejects impossible dates and out-of-range numbers with 400s', async () => {
    const user = await signUp();
    expect((await user.api.get('/api/stores/estimate?week_start_date=2026-02-31')).status).toBe(400);
    expect((await user.api.get('/api/grocery?week_start_date=nope')).status).toBe(400);
    expect((await user.api.get('/api/budget/monthly?month=2026-13')).status).toBe(400);
    expect((await user.api.get('/api/meals?start_date=2026-13-01')).status).toBe(400);
    expect((await user.api.get('/api/cook-history?limit=-1')).status).toBe(400);
    expect((await user.api.post('/api/pantry/consume-servings').send({ meal_portion_id: 1, servings_consumed: -3 })).status).toBe(400);
  });
});

describe('plan commit', () => {
  it('keeps a running budget window when a plan is saved', async () => {
    const user = await signUp();
    await user.api.post('/api/planner/budget').send({ budget_amount: 300, period_days: 30 });
    await pool.query(
      "UPDATE meal_plan_preferences SET budget_start_date = '2026-11-01' WHERE household_id = $1",
      [user.householdId]
    );
    const commit = await user.api.post('/api/planner/commit').send({
      goals: { start_date: '2026-11-29', period_days: 7, budget_amount: 300, meal_slots: ['dinner'], servings: 2 },
      meals: [],
      add_to_grocery: false,
    });
    expect(commit.status).toBe(201);
    const prefs = await pool.query(
      "SELECT to_char(budget_start_date, 'YYYY-MM-DD') AS start FROM meal_plan_preferences WHERE household_id = $1",
      [user.householdId]
    );
    expect(prefs.rows[0].start).toBe('2026-11-01');
  });
});
