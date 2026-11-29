import { describe, it, expect } from 'vitest';
import { signUp } from './helpers';

describe('freezer inventory and thaw reminders', () => {
  it('uses frozen stock for grocery generation and reminds before the planned meal', async () => {
    const user = await signUp();
    const recipe = await user.api.post('/api/recipes').send({
      name: 'Chicken and Rice',
      servings: 2,
      instructions: 'Cook.',
      ingredients: [
        { name: 'chicken breasts', quantity: 4, unit: 'count' },
        { name: 'rice', quantity: 1, unit: 'cup' },
      ],
    });
    expect(recipe.status).toBe(201);
    const details = await user.api.get(`/api/recipes/${recipe.body.id}`);
    const chicken = details.body.ingredients.find((ingredient: { name: string }) => ingredient.name === 'chicken breasts');

    expect((await user.api.post('/api/pantry/freezer').send({
      ingredient_id: chicken.ingredient_id,
      quantity: 4,
      unit: 'count',
      frozen_on: '2026-11-10',
      thaw_lead_days: 1,
    })).status).toBe(201);
    await user.api.post('/api/meals').send({
      recipe_id: recipe.body.id,
      meal_date: '2026-11-18',
      meal_type: 'dinner',
      servings: 2,
    });

    const groceries = await user.api.post('/api/grocery/generate').send({
      week_start_date: '2026-11-16',
      week_end_date: '2026-11-22',
    });
    expect(groceries.status).toBe(200);
    expect(groceries.body.map((item: { ingredient_name: string }) => item.ingredient_name)).toEqual(['rice']);

    const reminders = await user.api.get('/api/pantry/thaw-reminders?start_date=2026-11-16&end_date=2026-11-22');
    expect(reminders.status).toBe(200);
    expect(reminders.body).toContainEqual(expect.objectContaining({
      recipe_name: 'Chicken and Rice',
      ingredient_name: 'chicken breasts',
      meal_date: '2026-11-18',
      thaw_date: '2026-11-17',
      quantity_to_thaw: 4,
      enough_in_freezer: true,
    }));
  });

  it('adds compatible quantities together and rejects invalid lead times', async () => {
    const user = await signUp();
    const ingredient = await user.api.post('/api/ingredients').send({ name: 'Frozen berries' });
    const initial = await user.api.post('/api/pantry/freezer').send({
      ingredient_id: ingredient.body.id,
      quantity: 2,
      unit: 'cup',
      frozen_on: '2026-11-10',
      thaw_lead_days: 1,
    });
    expect(initial.status).toBe(201);

    const restocked = await user.api.post('/api/pantry/freezer').send({
      ingredient_id: ingredient.body.id,
      quantity: 1,
      unit: 'cup',
      frozen_on: '2026-11-12',
      thaw_lead_days: 2,
    });
    expect(restocked.status).toBe(201);
    const inventory = await user.api.get('/api/pantry/freezer');
    expect(inventory.body).toHaveLength(1);
    expect(inventory.body[0]).toMatchObject({ quantity: 3, unit: 'cup', frozen_on: '2026-11-10', thaw_lead_days: 2 });

    const invalid = await user.api.post('/api/pantry/freezer').send({
      ingredient_id: ingredient.body.id,
      quantity: 1,
      unit: 'cup',
      frozen_on: '2026-11-12',
      thaw_lead_days: 8,
    });
    expect(invalid.status).toBe(400);
  });
});
