// The food log: cooking takes what it used out of the pantry (in the pantry's
// units), Undo puts it back, tossing records waste, and stocking is logged.
import { describe, it, expect } from 'vitest';
import { convertQuantity } from '../src/services/units';
import { signUp, TestUser } from './helpers';

describe('convertQuantity', () => {
  it('converts within volume and within weight', () => {
    expect(convertQuantity(2, 'cups', 'ml')).toBeCloseTo(473.18, 1);
    expect(convertQuantity(3, 'tsp', 'Tablespoons')).toBeCloseTo(1, 3);
    expect(convertQuantity(16, 'ounces', 'lb')).toBeCloseTo(1, 3);
    expect(convertQuantity(1, 'kg', 'g')).toBe(1000);
    expect(convertQuantity(1, 'litre', 'ml')).toBe(1000);
  });

  it('treats a missing unit, "count" and "pieces" as the same thing', () => {
    expect(convertQuantity(4, '', 'count')).toBe(4);
    expect(convertQuantity(4, null, 'pieces')).toBe(4);
  });

  it("won't convert between volume and weight", () => {
    expect(convertQuantity(1, 'cup', 'lb')).toBeNull();
    expect(convertQuantity(1, 'cup', 'count')).toBeNull();
  });
});

async function bowlRecipe(user: TestUser) {
  const res = await user.api.post('/api/recipes').send({
    name: 'Rice Bowl',
    servings: 2,
    instructions: 'Cook.',
    ingredients: [
      { name: 'rice', quantity: 1, unit: 'cup' },
      { name: 'eggs', quantity: 4, unit: 'count' },
      { name: 'olive oil', quantity: 2, unit: 'tbsp' },
      { name: 'spinach', quantity: 2, unit: 'cup' },
      { name: 'salt' },
    ],
  });
  expect(res.status).toBe(201);
  const details = await user.api.get(`/api/recipes/${res.body.id}`);
  const ids: Record<string, number> = {};
  for (const i of details.body.ingredients) ids[i.name] = i.ingredient_id;
  return { recipeId: res.body.id as number, ids };
}

async function stock(user: TestUser, ingredientId: number, quantity: number, unit: string, extra: object = {}) {
  const res = await user.api.post('/api/pantry').send({ ingredient_id: ingredientId, quantity, unit, ...extra });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function pantryByName(user: TestUser) {
  const rows = (await user.api.get('/api/pantry')).body as Array<{ ingredient_name: string; quantity: number; unit: string; expiration_date: string | null }>;
  return Object.fromEntries(rows.map(r => [r.ingredient_name, r]));
}

describe('cooking takes from the pantry', () => {
  it('suggests amounts in pantry units, applies them with the cook, and Undo restores them', async () => {
    const user = await signUp();
    const { recipeId, ids } = await bowlRecipe(user);
    const rice = await stock(user, ids.rice, 500, 'ml');
    const eggs = await stock(user, ids.eggs, 6, 'count', { expiration_date: '2026-12-20' });
    const oil = await stock(user, ids['olive oil'], 1, 'l', { is_staple: true });
    const spinach = await stock(user, ids.spinach, 10, 'oz');

    // Twice the recipe: 2 cups of rice, 8 eggs.
    const preview = await user.api.post('/api/cook-history/preview').send({ recipe_id: recipeId, servings_cooked: 4 });
    expect(preview.status).toBe(200);
    const rows = Object.fromEntries(preview.body.rows.map((r: { pantry_id: number }) => [r.pantry_id, r]));
    expect(rows[rice]).toMatchObject({ have: 500, unit: 'ml', suggested: 473.18, include: true });
    expect(rows[eggs]).toMatchObject({ have: 6, suggested: 6, include: true }); // capped at what's on hand
    expect(rows[oil]).toMatchObject({ is_staple: true, include: false });
    expect(rows[spinach]).toMatchObject({ suggested: null, include: false }); // cups vs ounces
    expect(rows[spinach].recipe_amount).toBe('4 cup spinach');
    expect(preview.body.rows).toHaveLength(4); // salt has no amount

    const cook = await user.api.post('/api/cook-history').send({
      recipe_id: recipeId, recipe_name: 'Rice Bowl', servings_cooked: 4,
      deductions: [
        { pantry_id: rice, quantity: 473.18 },
        { pantry_id: eggs, quantity: 6 },
        { pantry_id: spinach, quantity: 3 },
      ],
    });
    expect(cook.status).toBe(201);
    expect(cook.body.pantry_used).toHaveLength(3);

    let pantry = await pantryByName(user);
    expect(pantry.rice.quantity).toBe(26.82);
    expect(pantry.eggs).toBeUndefined(); // ran out
    expect(pantry.spinach.quantity).toBe(7);
    expect(pantry['olive oil'].quantity).toBe(1);

    const used = (await user.api.get('/api/pantry/events?kind=used')).body;
    expect(used).toHaveLength(3);
    expect(used.every((e: { cook_history_id: number }) => e.cook_history_id === cook.body.id)).toBe(true);

    const undo = await user.api.delete(`/api/cook-history/${cook.body.id}?restore=true`);
    expect(undo.status).toBe(200);
    expect(undo.body.restored).toBe(3);

    pantry = await pantryByName(user);
    expect(pantry.rice.quantity).toBe(500);
    expect(pantry.eggs).toMatchObject({ quantity: 6, unit: 'count', expiration_date: '2026-12-20' });
    expect(pantry.spinach.quantity).toBe(10);
    expect((await user.api.get('/api/pantry/events?kind=used')).body).toHaveLength(0);
    expect((await user.api.get('/api/cook-history')).body).toHaveLength(0);
  });

  it('deleting a cook from history without restore leaves the pantry alone', async () => {
    const user = await signUp();
    const { recipeId, ids } = await bowlRecipe(user);
    const rice = await stock(user, ids.rice, 2, 'cup');
    const cook = await user.api.post('/api/cook-history').send({
      recipe_id: recipeId, recipe_name: 'Rice Bowl', deductions: [{ pantry_id: rice, quantity: 1 }],
    });
    expect((await user.api.delete(`/api/cook-history/${cook.body.id}`)).body.restored).toBe(0);
    expect((await pantryByName(user)).rice.quantity).toBe(1);
    // The food was still used: the event stays, just no longer tied to a cook.
    const used = (await user.api.get('/api/pantry/events?kind=used')).body;
    expect(used).toHaveLength(1);
    expect(used[0].cook_history_id).toBeNull();
  });

  it("can't preview, deduct from or restore another household's data", async () => {
    const owner = await signUp();
    const other = await signUp();
    const { recipeId, ids } = await bowlRecipe(owner);
    const rice = await stock(owner, ids.rice, 2, 'cup');

    expect((await other.api.post('/api/cook-history/preview').send({ recipe_id: recipeId, servings_cooked: 2 })).status).toBe(404);

    const cook = await other.api.post('/api/cook-history').send({
      recipe_name: 'Sneaky', deductions: [{ pantry_id: rice, quantity: 2 }],
    });
    expect(cook.status).toBe(201);
    expect(cook.body.pantry_used).toEqual([]);
    expect((await pantryByName(owner)).rice.quantity).toBe(2);

    const mine = await owner.api.post('/api/cook-history').send({
      recipe_id: recipeId, recipe_name: 'Rice Bowl', deductions: [{ pantry_id: rice, quantity: 1 }],
    });
    expect((await other.api.delete(`/api/cook-history/${mine.body.id}?restore=true`)).status).toBe(404);
    expect((await pantryByName(owner)).rice.quantity).toBe(1);
  });

  it('rejects malformed deductions', async () => {
    const user = await signUp();
    for (const deductions of [[{ pantry_id: 'x', quantity: 1 }], [{ pantry_id: 1, quantity: -1 }], 'all']) {
      const res = await user.api.post('/api/cook-history').send({ recipe_name: 'Toast', deductions });
      expect(res.status).toBe(400);
    }
    expect((await user.api.get('/api/cook-history')).body).toHaveLength(0);
  });
});

describe('tossing', () => {
  it('records part or all of an item as waste', async () => {
    const user = await signUp();
    const { ids } = await bowlRecipe(user);
    const eggs = await stock(user, ids.eggs, 6, 'count', { expiration_date: '2026-12-01' });

    const some = await user.api.post(`/api/pantry/${eggs}/toss`).send({ quantity: 2 });
    expect(some.body).toMatchObject({ removed: false, tossed: 2, remaining: 4 });
    expect((await pantryByName(user)).eggs.quantity).toBe(4);

    const rest = await user.api.post(`/api/pantry/${eggs}/toss`).send({});
    expect(rest.body).toMatchObject({ removed: true, tossed: 4 });
    expect((await pantryByName(user)).eggs).toBeUndefined();

    const tossed = (await user.api.get('/api/pantry/events?kind=tossed')).body;
    expect(tossed.map((e: { quantity: number }) => e.quantity)).toEqual([4, 2]); // newest first
    expect(tossed[0]).toMatchObject({ item_name: 'eggs', unit: 'count' });
  });

  it("rejects bad amounts and other households' items", async () => {
    const owner = await signUp();
    const other = await signUp();
    const { ids } = await bowlRecipe(owner);
    const eggs = await stock(owner, ids.eggs, 6, 'count');
    expect((await owner.api.post(`/api/pantry/${eggs}/toss`).send({ quantity: -1 })).status).toBe(400);
    expect((await other.api.post(`/api/pantry/${eggs}/toss`).send({})).status).toBe(404);
    expect((await pantryByName(owner)).eggs.quantity).toBe(6);
    expect((await other.api.get('/api/pantry/events')).body).toEqual([]);
  });
});

describe('stocking', () => {
  it('logs new items and increases, but not edits downwards', async () => {
    const user = await signUp();
    const { ids } = await bowlRecipe(user);
    await stock(user, ids.rice, 2, 'cup');
    await stock(user, ids.rice, 5, 'cup'); // restocked 3 more
    await stock(user, ids.rice, 1, 'cup'); // corrected down: not a purchase
    const stocked = (await user.api.get('/api/pantry/events?kind=stocked')).body;
    expect(stocked.map((e: { quantity: number }) => e.quantity)).toEqual([3, 2]);
  });

  it('logs purchases moved from the grocery list', async () => {
    const user = await signUp();
    const item = await user.api.post('/api/grocery').send({ ingredient_name: 'Lemons', quantity: 3, unit: 'unit', week_start_date: '2026-11-30' });
    await user.api.patch(`/api/grocery/${item.body.id}/purchase`).send({ is_purchased: true });
    expect((await user.api.post('/api/grocery/add-to-pantry').send({ week_start_date: '2026-11-30' })).status).toBe(200);

    const stocked = (await user.api.get('/api/pantry/events?kind=stocked')).body;
    expect(stocked).toEqual([expect.objectContaining({ item_name: 'Lemons', quantity: 3, unit: 'unit' })]);

    const exported = (await user.api.get('/api/account/export')).body;
    expect(exported.food_log).toEqual([expect.objectContaining({ kind: 'stocked', item_name: 'Lemons' })]);
  });
});
