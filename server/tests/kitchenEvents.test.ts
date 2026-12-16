// The food log: a logged cook records what it took from each pantry lot, Undo
// puts it back (and takes back the leftovers it stored), tossing records
// waste, and stocking is logged.
import { describe, it, expect } from 'vitest';
import { signUp, TestUser } from './helpers';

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
  it('logs what each lot gave, and Undo restores the lots and removes the leftovers', async () => {
    const user = await signUp();
    const { recipeId, ids } = await bowlRecipe(user);
    const rice = await stock(user, ids.rice, 500, 'ml');
    const eggs = await stock(user, ids.eggs, 6, 'count', { expiration_date: '2026-12-20', storage_location: 'fridge', lot_note: 'farm box' });
    const spinach = await stock(user, ids.spinach, 10, 'oz');

    const cook = await user.api.post('/api/cook-history').send({
      recipe_id: recipeId, recipe_name: 'Rice Bowl', servings_cooked: 4,
      deductions: [
        { pantry_id: rice, deduct_quantity: 473.18 },
        { pantry_id: eggs, remove_lot: true },
        { pantry_id: spinach, deduct_quantity: 3 },
      ],
      leftover: { servings: 2 },
    });
    expect(cook.status).toBe(201);
    expect(cook.body.deducted_count).toBe(3);

    let pantry = await pantryByName(user);
    expect(pantry.rice.quantity).toBe(26.82);
    expect(pantry.eggs).toBeUndefined(); // used up
    expect(pantry.spinach.quantity).toBe(7);
    expect((await user.api.get('/api/pantry/leftovers')).body).toHaveLength(1);

    const used = (await user.api.get('/api/pantry/events?kind=used')).body;
    expect(used).toHaveLength(3);
    expect(used.every((e: { cook_history_id: number }) => e.cook_history_id === cook.body.id)).toBe(true);
    expect(used.find((e: { item_name: string }) => e.item_name === 'eggs')).toMatchObject({ quantity: 6, unit: 'count' });

    const undo = await user.api.delete(`/api/cook-history/${cook.body.id}?restore=true`);
    expect(undo.status).toBe(200);
    expect(undo.body.restored).toBe(3);

    pantry = await pantryByName(user);
    expect(pantry.rice.quantity).toBe(500);
    expect(pantry.eggs).toMatchObject({
      quantity: 6, unit: 'count', expiration_date: '2026-12-20', storage_location: 'fridge', lot_note: 'farm box',
    });
    expect(pantry.spinach.quantity).toBe(10);
    expect((await user.api.get('/api/pantry/leftovers')).body).toHaveLength(0);
    expect((await user.api.get('/api/pantry/events?kind=used')).body).toHaveLength(0);
    expect((await user.api.get('/api/cook-history')).body).toHaveLength(0);
  });

  it('deleting a cook from history without restore leaves the pantry alone', async () => {
    const user = await signUp();
    const { recipeId, ids } = await bowlRecipe(user);
    const rice = await stock(user, ids.rice, 2, 'cup');
    const cook = await user.api.post('/api/cook-history').send({
      recipe_id: recipeId, recipe_name: 'Rice Bowl', deductions: [{ pantry_id: rice, deduct_quantity: 1 }],
    });
    expect((await user.api.delete(`/api/cook-history/${cook.body.id}`)).body.restored).toBe(0);
    expect((await pantryByName(user)).rice.quantity).toBe(1);
    // The food was still used: the event stays, just no longer tied to a cook.
    const used = (await user.api.get('/api/pantry/events?kind=used')).body;
    expect(used).toHaveLength(1);
    expect(used[0].cook_history_id).toBeNull();
  });

  it("can't deduct from or restore another household's pantry", async () => {
    const owner = await signUp();
    const other = await signUp();
    const { recipeId, ids } = await bowlRecipe(owner);
    const rice = await stock(owner, ids.rice, 2, 'cup');

    const sneaky = await other.api.post('/api/cook-history').send({
      recipe_name: 'Sneaky', deductions: [{ pantry_id: rice, deduct_quantity: 2 }],
    });
    expect(sneaky.status).toBe(201);
    expect(sneaky.body.deducted_count).toBe(0);
    expect((await pantryByName(owner)).rice.quantity).toBe(2);
    expect((await other.api.get('/api/pantry/events')).body).toEqual([]);

    const mine = await owner.api.post('/api/cook-history').send({
      recipe_id: recipeId, recipe_name: 'Rice Bowl', deductions: [{ pantry_id: rice, deduct_quantity: 1 }],
    });
    expect((await other.api.delete(`/api/cook-history/${mine.body.id}?restore=true`)).status).toBe(404);
    expect((await pantryByName(owner)).rice.quantity).toBe(1);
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
  it('logs every addition, including ones merged into an existing lot', async () => {
    const user = await signUp();
    const { ids } = await bowlRecipe(user);
    await stock(user, ids.rice, 2, 'cup');
    await stock(user, ids.rice, 3, 'cup'); // the same lot, topped up
    expect((await pantryByName(user)).rice.quantity).toBe(5);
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
