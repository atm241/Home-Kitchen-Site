import { describe, it, expect } from 'vitest';
import { signUp, createRecipe } from './helpers';

const WEEK_START = '2026-11-16';
const WEEK_END = '2026-11-22';

describe('grocery list', () => {
  it('builds the list from planned meals, scaled by servings, minus the pantry', async () => {
    const user = await signUp();
    const recipeId = await createRecipe(user); // serves 2: 200 g spaghetti, 2 tbsp olive oil
    const recipe = (await user.api.get(`/api/recipes/${recipeId}`)).body;
    const spaghetti = recipe.ingredients.find((i: { name: string }) => i.name === 'spaghetti');

    await user.api.post('/api/meals').send({ recipe_id: recipeId, meal_date: '2026-11-18', meal_type: 'dinner', servings: 4 });
    await user.api.post('/api/pantry').send({ ingredient_id: spaghetti.ingredient_id, quantity: 150, unit: 'gram' });

    const res = await user.api.post('/api/grocery/generate').send({ week_start_date: WEEK_START, week_end_date: WEEK_END });
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.map((i: { ingredient_name: string; quantity: number }) => [i.ingredient_name, i.quantity]));
    expect(byName.spaghetti).toBe(250); // 400 needed for 4 servings, 150 on hand
    expect(byName['olive oil']).toBe(4);
  });

  it('syncs planned groceries repeatedly without losing manual or purchased items', async () => {
    const user = await signUp();
    const recipeId = await createRecipe(user);
    const meal = await user.api.post('/api/meals').send({
      recipe_id: recipeId,
      meal_date: '2026-11-18',
      meal_type: 'dinner',
      servings: 4,
    });
    const manual = await user.api.post('/api/grocery').send({
      ingredient_name: 'spaghetti',
      quantity: 100,
      unit: 'g',
      week_start_date: WEEK_START,
    });
    await user.api.patch(`/api/grocery/${manual.body.id}/purchase`).send({ is_purchased: true });

    const sync = () => user.api.post('/api/grocery/generate').send({
      week_start_date: WEEK_START,
      week_end_date: WEEK_END,
    });
    const first = await sync();
    const spaghetti = first.body.filter((item: { ingredient_name: string }) => item.ingredient_name === 'spaghetti');
    expect(spaghetti.reduce((sum: number, item: { quantity: number }) => sum + Number(item.quantity), 0)).toBe(400);
    expect(spaghetti.find((item: { id: number }) => item.id === manual.body.id)).toMatchObject({
      is_purchased: true,
      is_plan_generated: false,
    });
    expect(spaghetti.filter((item: { is_plan_generated: boolean }) => item.is_plan_generated)).toHaveLength(1);

    const second = await sync();
    const spaghettiAfterSync = second.body.filter((item: { ingredient_name: string }) => item.ingredient_name === 'spaghetti');
    expect(spaghettiAfterSync.reduce((sum: number, item: { quantity: number }) => sum + Number(item.quantity), 0)).toBe(400);
    expect(spaghettiAfterSync.find((item: { id: number }) => item.id === manual.body.id)?.is_purchased).toBe(true);

    await user.api.delete(`/api/meals/${meal.body.id}`);
    const afterPlanRemoval = await sync();
    expect(afterPlanRemoval.body.map((item: { ingredient_name: string }) => item.ingredient_name)).toEqual(['spaghetti']);
    expect(afterPlanRemoval.body[0]).toMatchObject({ id: manual.body.id, is_purchased: true });
  });

  it('adds, checks off and removes a manual item', async () => {
    const user = await signUp();
    const added = await user.api.post('/api/grocery').send({ ingredient_name: 'lemons', quantity: 3, unit: 'unit', week_start_date: WEEK_START });
    expect(added.status).toBe(201);

    // Phones resend saved check-offs, so a malformed one must be refused, not retried forever on a 500.
    for (const is_purchased of ['yes', null, 1]) {
      expect((await user.api.patch(`/api/grocery/${added.body.id}/purchase`).send({ is_purchased })).status).toBe(400);
    }
    expect((await user.api.patch(`/api/grocery/${added.body.id}/purchase`).send({ is_purchased: true })).status).toBe(200);
    let list = (await user.api.get(`/api/grocery?week_start_date=${WEEK_START}`)).body;
    expect(list.find((i: { id: number }) => i.id === added.body.id).is_purchased).toBe(true);

    await user.api.delete(`/api/grocery/${added.body.id}`);
    list = (await user.api.get(`/api/grocery?week_start_date=${WEEK_START}`)).body;
    expect(list.find((i: { id: number }) => i.id === added.body.id)).toBeUndefined();
  });

  it('gives each item a tidy display name and keeps the recipe line', async () => {
    const user = await signUp();
    const cream = await user.api.post('/api/grocery').send({ ingredient_name: 'c. heavy cream', quantity: 1, unit: 'cup', week_start_date: WEEK_START });
    expect(cream.body).toMatchObject({ ingredient_name: 'c. heavy cream', display_name: 'Heavy cream' });
    await user.api.post('/api/grocery').send({ ingredient_name: 'Greek Yogurt', quantity: 1, unit: 'unit', week_start_date: WEEK_START });

    const list = (await user.api.get(`/api/grocery?week_start_date=${WEEK_START}`)).body;
    const names = Object.fromEntries(list.map((i: { ingredient_name: string; display_name: string }) => [i.ingredient_name, i.display_name]));
    expect(names['c. heavy cream']).toBe('Heavy cream');
    expect(names['Greek Yogurt']).toBe('Greek Yogurt'); // already clean: the household's spelling stays
  });

  it('counts what the pantry has under a tidier name', async () => {
    const user = await signUp();
    const recipe = await user.api.post('/api/recipes').send({
      name: 'Garlic Soup', servings: 2, instructions: 'Simmer.',
      ingredients: [
        { name: 'garlic cloves, minced', quantity: 6, unit: 'unit' },
        { name: 'vegetable broth', quantity: 4, unit: 'cup' },
        { name: 'lemons', quantity: 2, unit: 'unit' },
      ],
    });
    const stock = async (name: string, quantity: number, unit: string) => {
      const ing = await user.api.post('/api/ingredients').send({ name });
      await user.api.post('/api/pantry').send({ ingredient_id: ing.body.id, quantity, unit });
    };
    await stock('Garlic', 1, 'head'); // a different unit: having some is enough
    await stock('Vegetable Broth', 1, 'cup'); // same unit: buy the other 3
    await user.api.post('/api/meals').send({ recipe_id: recipe.body.id, meal_date: '2026-11-18', meal_type: 'dinner', servings: 2 });

    const res = await user.api.post('/api/grocery/generate').send({ week_start_date: WEEK_START, week_end_date: WEEK_END });
    const byName = Object.fromEntries(res.body.map((i: { ingredient_name: string; quantity: number }) => [i.ingredient_name, i.quantity]));
    expect(byName).toEqual({ 'vegetable broth': 3, lemons: 2 });
  });

  it('moves bought items to the pantry under one tidy name', async () => {
    const user = await signUp();
    for (const [name, quantity] of [['garlic cloves, minced', 3], ['large garlic cloves, thinly sliced', 2]] as const) {
      const item = await user.api.post('/api/grocery').send({ ingredient_name: name, quantity, unit: 'unit', week_start_date: WEEK_START });
      await user.api.patch(`/api/grocery/${item.body.id}/purchase`).send({ is_purchased: true });
    }
    expect((await user.api.post('/api/grocery/add-to-pantry').send({ week_start_date: WEEK_START })).status).toBe(200);

    const pantry = (await user.api.get('/api/pantry')).body;
    expect(pantry).toHaveLength(1);
    expect(pantry[0]).toMatchObject({ ingredient_name: 'Garlic', quantity: 5 });

    // Buying more later restocks the same row.
    const more = await user.api.post('/api/grocery').send({ ingredient_name: 'garlic cloves', quantity: 4, unit: 'unit', week_start_date: '2026-11-23' });
    await user.api.patch(`/api/grocery/${more.body.id}/purchase`).send({ is_purchased: true });
    await user.api.post('/api/grocery/add-to-pantry').send({ week_start_date: '2026-11-23' });
    const after = (await user.api.get('/api/pantry')).body;
    expect(after).toHaveLength(1);
    expect(after[0].quantity).toBe(9);
  });
});
