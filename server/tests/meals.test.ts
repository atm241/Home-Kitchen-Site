import { describe, it, expect } from 'vitest';
import { signUp, createRecipe, TestUser } from './helpers';

async function plan(user: TestUser, recipeId: number, date: string, meal_type = 'dinner') {
  const res = await user.api.post('/api/meals').send({ recipe_id: recipeId, meal_date: date, meal_type, servings: 2 });
  if (res.status !== 201) throw new Error(`plan failed: ${res.status}`);
  return res.body.id as number;
}

async function plannedDates(user: TestUser): Promise<string[]> {
  const res = await user.api.get('/api/calendar/combined?start_date=2026-10-01&end_date=2027-01-31');
  return res.body
    .filter((i: { type: string }) => i.type === 'meal')
    .map((i: { date: string }) => String(i.date).slice(0, 10))
    .sort();
}

describe('clearing meals for a week or month', () => {
  it('removes exactly the meals inside the range, both ends included', async () => {
    const user = await signUp();
    const recipe = await createRecipe(user);
    for (const d of ['2026-11-15', '2026-11-16', '2026-11-18', '2026-11-22', '2026-11-23']) {
      await plan(user, recipe, d);
    }
    await plan(user, recipe, '2026-11-18', 'lunch');

    const res = await user.api.delete('/api/meals?start_date=2026-11-16&end_date=2026-11-22');
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(4);
    expect(await plannedDates(user)).toEqual(['2026-11-15', '2026-11-23']);
  });

  it('clears a whole month without touching the days around it', async () => {
    const user = await signUp();
    const recipe = await createRecipe(user);
    for (const d of ['2026-10-31', '2026-11-01', '2026-11-30', '2026-12-01']) await plan(user, recipe, d);

    const res = await user.api.delete('/api/meals?start_date=2026-11-01&end_date=2026-11-30');
    expect(res.body.deleted).toBe(2);
    expect(await plannedDates(user)).toEqual(['2026-10-31', '2026-12-01']);
  });

  it('keeps non-meal calendar events', async () => {
    const user = await signUp();
    await user.api.post('/api/calendar').send({ title: 'Book club', event_date: '2026-11-18', event_type: 'event' });
    await user.api.delete('/api/meals?start_date=2026-11-16&end_date=2026-11-22');
    const items = (await user.api.get('/api/calendar/combined?start_date=2026-11-16&end_date=2026-11-22')).body;
    expect(items.map((i: { title: string }) => i.title)).toContain('Book club');
  });

  it("never touches another household's meals", async () => {
    const alice = await signUp();
    const bob = await signUp();
    await plan(alice, await createRecipe(alice), '2026-11-18');
    const res = await bob.api.delete('/api/meals?start_date=2026-11-16&end_date=2026-11-22');
    expect(res.body.deleted).toBe(0);
    expect(await plannedDates(alice)).toEqual(['2026-11-18']);
  });

  it('refuses missing, backwards, malformed or oversized ranges', async () => {
    const user = await signUp();
    await plan(user, await createRecipe(user), '2026-11-18');
    const bad = [
      '/api/meals',
      '/api/meals?start_date=2026-11-16',
      '/api/meals?start_date=2026-11-22&end_date=2026-11-16',
      '/api/meals?start_date=nov&end_date=dec',
      '/api/meals?start_date=2026-01-01&end_date=2026-12-31',
    ];
    for (const url of bad) expect((await user.api.delete(url)).status).toBe(400);
    expect(await plannedDates(user)).toEqual(['2026-11-18']);
  });
});

describe('calendar dates', () => {
  it('come back as plain calendar days, so no time zone can shift them', async () => {
    const user = await signUp();
    await plan(user, await createRecipe(user), '2026-11-03');
    const items = (await user.api.get('/api/calendar/combined?start_date=2026-11-01&end_date=2026-11-05')).body;
    expect(items[0].date).toBe('2026-11-03');
    const pantryIngredient = (await user.api.get('/api/ingredients')).body[0].id;
    const pantry = await user.api.post('/api/pantry').send({ ingredient_id: pantryIngredient, quantity: 1, unit: 'unit', expiration_date: '2026-12-01' });
    expect(pantry.body.expiration_date).toBe('2026-12-01');
  });
});

describe('calendar calories', () => {
  it('reports the recipe\'s per-serving calories, however many servings are planned', async () => {
    const user = await signUp();
    const recipe = await user.api.post('/api/recipes').send({
      name: 'Per-serving check', servings: 4, calories: 600,
      ingredients: [{ name: 'pasta', quantity: 1, unit: 'pound' }],
    });
    await plan(user, recipe.body.id, '2026-11-18');
    await user.api.post('/api/meals').send({ recipe_id: recipe.body.id, meal_date: '2026-11-19', meal_type: 'dinner', servings: 6 });
    const items = (await user.api.get('/api/calendar/combined?start_date=2026-11-18&end_date=2026-11-19')).body;
    expect(items.map((i: { calories: number }) => i.calories)).toEqual([600, 600]);
  });
});
