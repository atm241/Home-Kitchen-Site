import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import pool from '../src/config/database';
import { signUp, TestUser } from './helpers';

// The pantry holds lots (the same ingredient fresh in the fridge and frozen
// at once), quantities compare across units, leftovers are tracked in
// servings, and logging a cook can take what was used out of the pantry.

const WEEK_START = '2026-11-16';
const WEEK_END = '2026-11-22';

const daysFromToday = async (days: number) =>
  (await pool.query("SELECT to_char(CURRENT_DATE + $1::int, 'YYYY-MM-DD') AS d", [days])).rows[0].d as string;

async function ingredient(user: TestUser, name: string, category?: string): Promise<number> {
  const res = await user.api.post('/api/ingredients').send({ name, category });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function addLot(user: TestUser, body: Record<string, unknown>) {
  const res = await user.api.post('/api/pantry').send(body);
  expect(res.status).toBe(201);
  return res.body as {
    id: number; quantity: number; unit: string; storage_location: string; is_frozen: boolean;
    frozen_on: string | null; expiration_date: string | null; lot_note: string | null;
  };
}

async function recipe(user: TestUser, name: string, servings: number, ingredients: unknown[]): Promise<number> {
  const res = await user.api.post('/api/recipes').send({ name, servings, instructions: 'Cook.', ingredients });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function schedule(user: TestUser, recipeId: number, date: string, servings: number) {
  const res = await user.api.post('/api/meals').send({ recipe_id: recipeId, meal_date: date, meal_type: 'dinner', servings });
  expect(res.status).toBe(201);
}

describe('pantry lots', () => {
  it('holds a fresh fridge lot and a frozen lot of the same ingredient at once', async () => {
    const user = await signUp();
    const chicken = await ingredient(user, 'Chicken Breast', 'Proteins');

    const fresh = await addLot(user, { ingredient_id: chicken, quantity: 1, unit: 'lb', expiration_date: '2026-12-10' });
    expect(fresh).toMatchObject({ storage_location: 'fridge', is_frozen: false }); // inferred from the category
    const frozen = await addLot(user, { ingredient_id: chicken, quantity: 2, unit: 'lb', is_frozen: true, frozen_on: '2026-11-01' });
    expect(frozen).toMatchObject({ storage_location: 'freezer', is_frozen: true, frozen_on: '2026-11-01' });
    expect(frozen.id).not.toBe(fresh.id);

    // The same place and expiry is the same lot: it's topped up, converting units.
    const topped = await addLot(user, { ingredient_id: chicken, quantity: 8, unit: 'oz', expiration_date: '2026-12-10', storage_location: 'fridge' });
    expect(topped).toMatchObject({ id: fresh.id, quantity: 1.5, unit: 'lb' });

    // A different expiry, or create_new_lot, makes a new lot.
    const later = await addLot(user, { ingredient_id: chicken, quantity: 1, unit: 'lb', expiration_date: '2026-12-14' });
    const forced = await addLot(user, {
      ingredient_id: chicken, quantity: 1, unit: 'lb', expiration_date: '2026-12-10', create_new_lot: true, lot_note: 'from the farmers market',
    });
    expect(new Set([fresh.id, later.id, forced.id]).size).toBe(3);
    expect(forced.lot_note).toBe('from the farmers market');

    const pantry = (await user.api.get('/api/pantry')).body;
    expect(pantry).toHaveLength(4);
    // Fridge lots first (soonest expiry first), the freezer last.
    expect(pantry.map((p: { id: number }) => p.id)).toEqual([fresh.id, forced.id, later.id, frozen.id]);

    const shelf = await addLot(user, { ingredient_id: await ingredient(user, 'Rice', 'Grains & Pasta'), quantity: 2, unit: 'cup' });
    expect(shelf.storage_location).toBe('pantry');
  });

  it('keeps is_frozen and storage_location in step on update and thaw', async () => {
    const user = await signUp();
    const peas = await ingredient(user, 'Peas', 'Produce');
    const lot = await addLot(user, { ingredient_id: peas, quantity: 1, unit: 'bag', storage_location: 'freezer', lot_note: 'garden' });
    expect(lot).toMatchObject({ is_frozen: true, storage_location: 'freezer' });
    expect(lot.frozen_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    let res = await user.api.put(`/api/pantry/${lot.id}`).send({ quantity: 1, unit: 'bag', is_frozen: false });
    expect(res.body).toMatchObject({ is_frozen: false, storage_location: 'fridge', frozen_on: null, lot_note: 'garden' });

    res = await user.api.put(`/api/pantry/${lot.id}`).send({ quantity: 1, unit: 'bag', storage_location: 'freezer', lot_note: null });
    expect(res.body).toMatchObject({ is_frozen: true, storage_location: 'freezer', lot_note: null });

    res = await user.api.put(`/api/pantry/${lot.id}`).send({ quantity: 1, unit: 'bag', storage_location: 'pantry' });
    expect(res.body).toMatchObject({ is_frozen: false, storage_location: 'pantry', frozen_on: null });

    res = await user.api.put(`/api/pantry/${lot.id}`).send({ quantity: 1, unit: 'bag', is_frozen: true });
    expect(res.body).toMatchObject({ is_frozen: true, storage_location: 'freezer' });

    const thawed = await user.api.post(`/api/pantry/${lot.id}/thaw`);
    expect(thawed.body).toMatchObject({ is_frozen: false, storage_location: 'fridge', frozen_on: null });

    for (const bad of [{ storage_location: 'garage' }, { lot_note: 'x'.repeat(121) }, { lot_note: 5 }]) {
      expect((await user.api.put(`/api/pantry/${lot.id}`).send({ quantity: 1, ...bad })).status).toBe(400);
    }
    expect((await user.api.post('/api/pantry').send({ ingredient_id: peas, create_new_lot: 'yes' })).status).toBe(400);
  });

  it('migration 018 is safe to re-run and leaves chosen locations alone', async () => {
    const user = await signUp();
    const kale = await ingredient(user, 'Kale', 'Produce');
    const lot = await addLot(user, { ingredient_id: kale, quantity: 1, unit: 'bunch', storage_location: 'pantry' });
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '018_pantry_lots_and_leftovers.sql'), 'utf8');
    await pool.query(sql);
    const row = await pool.query('SELECT storage_location FROM pantry WHERE id = $1', [lot.id]);
    expect(row.rows[0].storage_location).toBe('pantry');
  });
});

describe('unit conversion in grocery sync and thaw reminders', () => {
  it('counts every lot, across units, when building the grocery list', async () => {
    const user = await signUp();
    const chicken = await ingredient(user, 'Chicken Breast', 'Proteins');
    const milk = await ingredient(user, 'Milk', 'Dairy');
    // 3 chicken breasts (~510 g) are covered by a 2 lb bag in the freezer.
    await addLot(user, { ingredient_id: chicken, quantity: 2, unit: 'lb', is_frozen: true });
    // 2 cups of milk: 250 ml + half a cup on hand leaves about 0.44 cup to buy.
    await addLot(user, { ingredient_id: milk, quantity: 250, unit: 'ml', expiration_date: '2026-11-20' });
    await addLot(user, { ingredient_id: milk, quantity: 0.5, unit: 'cup', expiration_date: '2026-11-25' });

    const recipeId = await recipe(user, 'Chicken and Rice', 2, [
      { name: 'chicken breasts', quantity: 3, unit: 'count' },
      { name: 'milk', quantity: 2, unit: 'cup' },
      { name: 'rice', quantity: 1, unit: 'cup' },
    ]);
    await schedule(user, recipeId, '2026-11-18', 2);

    const res = await user.api.post('/api/grocery/generate').send({ week_start_date: WEEK_START, week_end_date: WEEK_END });
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.map((i: { ingredient_name: string; quantity: number; unit: string }) => [i.ingredient_name, [i.quantity, i.unit]]));
    expect(byName).toEqual({ milk: [0.44, 'cup'], rice: [1, 'cup'] });

    const reminders = (await user.api.get(`/api/pantry/thaw-reminders?start_date=${WEEK_START}&end_date=${WEEK_END}`)).body;
    expect(reminders).toEqual([expect.objectContaining({
      ingredient_name: 'Chicken Breast',
      quantity_to_thaw: 3,
      unit: 'count',
      quantity_on_hand: 2,
      unit_on_hand: 'lb',
      enough_in_freezer: true,
    })]);
  });

  it('draws a frozen lot down across meals in its own unit', async () => {
    const user = await signUp();
    const chicken = await ingredient(user, 'chicken breast', 'Proteins');
    await addLot(user, { ingredient_id: chicken, quantity: 2, unit: 'lb', is_frozen: true });
    const small = await recipe(user, 'Chicken Salad', 1, [{ name: 'chicken breast', quantity: 8, unit: 'oz' }]);
    const big = await recipe(user, 'Chicken Feast', 1, [{ name: 'chicken breast', quantity: 20, unit: 'oz' }]);
    await schedule(user, small, '2026-11-17', 1); // 8 oz of 32: enough
    await schedule(user, big, '2026-11-19', 1); // 20 more: 28 of 32, still enough
    await schedule(user, big, '2026-11-21', 1); // 48 of 32: not enough

    const reminders = (await user.api.get(`/api/pantry/thaw-reminders?start_date=${WEEK_START}&end_date=${WEEK_END}`)).body;
    expect(reminders.map((r: { enough_in_freezer: boolean }) => r.enough_in_freezer)).toEqual([true, true, false]);
  });
});

describe('leftovers', () => {
  it('adds, lists, updates and auto-deletes at zero servings', async () => {
    const user = await signUp();
    const recipeId = await recipe(user, 'Chili', 6, [{ name: 'beans', quantity: 2, unit: 'can' }]);

    const fridge = await user.api.post('/api/pantry/leftovers').send({ recipe_id: recipeId, name: 'Chili', servings_remaining: 3 });
    expect(fridge.status).toBe(201);
    expect(fridge.body).toMatchObject({
      recipe_id: recipeId, name: 'Chili', servings_remaining: 3, storage_location: 'fridge',
      expiration_date: await daysFromToday(4), cooked_on: await daysFromToday(0),
    });

    const freezer = await user.api.post('/api/pantry/leftovers').send({ name: 'Soup', servings_remaining: 2.5, storage_location: 'freezer', notes: 'two tubs' });
    expect(freezer.body).toMatchObject({ storage_location: 'freezer', expiration_date: await daysFromToday(90), notes: 'two tubs', recipe_id: null });

    const dated = await user.api.post('/api/pantry/leftovers').send({ name: 'Rice', servings_remaining: 1, expiration_date: '2026-01-02' });
    expect(dated.body.expiration_date).toBe('2026-01-02');

    const list = (await user.api.get('/api/pantry/leftovers')).body;
    expect(list.map((l: { id: number }) => l.id)).toEqual([dated.body.id, fridge.body.id, freezer.body.id]);
    expect(list[1]).toHaveProperty('image_url');

    let res = await user.api.patch(`/api/pantry/leftovers/${fridge.body.id}`).send({ servings_remaining: 1.5 });
    expect(res.body).toMatchObject({ servings_remaining: 1.5, storage_location: 'fridge', notes: null });

    // Moving it to the freezer restarts the clock for the freezer.
    res = await user.api.patch(`/api/pantry/leftovers/${fridge.body.id}`).send({ storage_location: 'freezer' });
    expect(res.body).toMatchObject({ storage_location: 'freezer', expiration_date: await daysFromToday(90) });

    res = await user.api.patch(`/api/pantry/leftovers/${fridge.body.id}`).send({ servings_remaining: 0 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, id: fridge.body.id });

    res = await user.api.delete(`/api/pantry/leftovers/${dated.body.id}`);
    expect(res.body).toEqual({ deleted: true, id: dated.body.id });
    expect((await user.api.get('/api/pantry/leftovers')).body.map((l: { id: number }) => l.id)).toEqual([freezer.body.id]);
  });

  it('rejects bad input and keeps households apart', async () => {
    const owner = await signUp();
    const stranger = await signUp();
    const recipeId = await recipe(owner, 'Stew', 4, [{ name: 'beef', quantity: 1, unit: 'lb' }]);

    for (const bad of [
      { name: 'x', servings_remaining: 0 },
      { name: 'x', servings_remaining: -1 },
      { name: '', servings_remaining: 1 },
      { name: 'x', servings_remaining: 1, storage_location: 'pantry' },
      { name: 'x', servings_remaining: 1, expiration_date: 'soon' },
    ]) {
      expect((await owner.api.post('/api/pantry/leftovers').send(bad)).status).toBe(400);
    }
    expect((await stranger.api.post('/api/pantry/leftovers').send({ recipe_id: recipeId, name: 'Stew', servings_remaining: 2 })).status).toBe(404);

    const mine = (await owner.api.post('/api/pantry/leftovers').send({ name: 'Stew', servings_remaining: 2 })).body;
    expect((await stranger.api.get('/api/pantry/leftovers')).body).toEqual([]);
    expect((await stranger.api.patch(`/api/pantry/leftovers/${mine.id}`).send({ servings_remaining: 0 })).status).toBe(404);
    expect((await stranger.api.patch(`/api/pantry/leftovers/${mine.id}`).send({ notes: 'mine now' })).status).toBe(404);
    expect((await stranger.api.delete(`/api/pantry/leftovers/${mine.id}`)).status).toBe(404);
    expect((await owner.api.get('/api/pantry/leftovers')).body).toEqual([expect.objectContaining({ id: mine.id, servings_remaining: 2, notes: null })]);
  });
});

describe('post-cook deduction', () => {
  async function tacoKitchen() {
    const user = await signUp();
    const chicken = await ingredient(user, 'Chicken Breast', 'Proteins');
    const tortillas = await ingredient(user, 'Tortillas', 'Grains & Pasta');
    const salt = await ingredient(user, 'Salt', 'Spices & Seasonings');
    const fridgeChicken = await addLot(user, { ingredient_id: chicken, quantity: 1.5, unit: 'lb', expiration_date: '2026-12-10' });
    const frozenChicken = await addLot(user, { ingredient_id: chicken, quantity: 2, unit: 'lb', is_frozen: true });
    const tortillaLot = await addLot(user, { ingredient_id: tortillas, quantity: 10, unit: 'count' });
    const saltLot = await addLot(user, { ingredient_id: salt, quantity: 500, unit: 'g', is_staple: true });
    const recipeId = await recipe(user, 'Chicken Tacos', 4, [
      { name: 'chicken breasts', quantity: 2, unit: 'count' },
      { name: 'tortillas', quantity: 8, unit: 'count' },
      { name: 'salt', quantity: 1, unit: 'tsp' },
      { name: 'sour cream', quantity: 0.5, unit: 'cup' },
    ]);
    return { user, recipeId, fridgeChicken, frozenChicken, tortillaLot, saltLot };
  }

  it('previews what cooking would use, from the right lots', async () => {
    const { user, recipeId, fridgeChicken, tortillaLot, saltLot } = await tacoKitchen();

    const res = await user.api.post('/api/cook-history/preview-deduction').send({ recipe_id: recipeId });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ recipe_id: recipeId, recipe_name: 'Chicken Tacos', recipe_servings: 4, servings_cooked: 4 });
    const byName = Object.fromEntries(res.body.items.map((i: { ingredient_name: string }) => [i.ingredient_name, i]));

    expect(byName['chicken breasts']).toEqual({
      ingredient_id: expect.any(Number),
      ingredient_name: 'chicken breasts',
      required_quantity: 2,
      required_unit: 'unit',
      matched_lot: {
        pantry_id: fridgeChicken.id, // the fridge before the freezer
        ingredient_name: 'Chicken Breast',
        storage_location: 'fridge',
        quantity: 1.5,
        unit: 'lb',
        is_staple: false,
        expiration_date: '2026-12-10',
      },
      suggested_deduct: 0.75,
      deduct_unit: 'lb',
      selected_by_default: true,
      convertible: true,
    });
    expect(byName.tortillas).toMatchObject({
      matched_lot: { pantry_id: tortillaLot.id, storage_location: 'pantry' },
      suggested_deduct: 8, deduct_unit: 'count', selected_by_default: true, convertible: true,
    });
    expect(byName.salt).toMatchObject({
      matched_lot: { pantry_id: saltLot.id, is_staple: true },
      suggested_deduct: 6, deduct_unit: 'g', selected_by_default: false, convertible: true,
    });
    expect(byName['sour cream']).toMatchObject({
      matched_lot: null, suggested_deduct: null, deduct_unit: null, selected_by_default: false, convertible: false,
    });

    // Scaled to the servings cooked, and capped at what the lot holds.
    const half = (await user.api.post('/api/cook-history/preview-deduction').send({ recipe_id: recipeId, servings_cooked: 2 })).body;
    expect(half.servings_cooked).toBe(2);
    const halfChicken = half.items.find((i: { ingredient_name: string }) => i.ingredient_name === 'chicken breasts');
    expect(halfChicken).toMatchObject({ required_quantity: 1, suggested_deduct: 0.37 });
    const triple = (await user.api.post('/api/cook-history/preview-deduction').send({ recipe_id: recipeId, servings_cooked: 12 })).body;
    expect(triple.items.find((i: { ingredient_name: string }) => i.ingredient_name === 'tortillas').suggested_deduct).toBe(10);

    expect((await user.api.post('/api/cook-history/preview-deduction').send({})).status).toBe(400);
    expect((await user.api.post('/api/cook-history/preview-deduction').send({ recipe_id: recipeId, servings_cooked: -2 })).status).toBe(400);
  });

  it('logs the cook, applies deductions and saves leftovers in one go', async () => {
    const { user, recipeId, fridgeChicken, frozenChicken, tortillaLot, saltLot } = await tacoKitchen();
    const stranger = await signUp();
    const strangerLot = await addLot(stranger, { ingredient_id: await ingredient(stranger, 'Cheese', 'Dairy'), quantity: 1, unit: 'lb' });

    const res = await user.api.post('/api/cook-history').send({
      recipe_id: recipeId,
      recipe_name: 'Chicken Tacos',
      servings_cooked: 4,
      deductions: [
        { pantry_id: fridgeChicken.id, deduct_quantity: 0.75 },
        { pantry_id: tortillaLot.id, deduct_quantity: 10 }, // used up: the lot goes
        { pantry_id: frozenChicken.id, remove_lot: true },
        { pantry_id: saltLot.id, deduct_quantity: 0 }, // nothing to take
        { pantry_id: strangerLot.id, deduct_quantity: 1 }, // not ours: skipped
      ],
      leftover: { servings: 2, notes: 'top shelf' },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      recipe_id: recipeId, recipe_name: 'Chicken Tacos', servings_cooked: 4, deducted_count: 3,
      leftover: {
        recipe_id: recipeId, name: 'Chicken Tacos', servings_remaining: 2, storage_location: 'fridge',
        expiration_date: await daysFromToday(4), notes: 'top shelf',
      },
    });

    const pantry = (await user.api.get('/api/pantry')).body;
    expect(pantry.map((p: { id: number; quantity: number }) => [p.id, p.quantity])).toEqual([
      [fridgeChicken.id, 0.75],
      [saltLot.id, 500],
    ]);
    const untouched = await pool.query('SELECT quantity FROM pantry WHERE id = $1', [strangerLot.id]);
    expect(untouched.rows[0].quantity).toBe(1);

    expect((await user.api.get('/api/pantry/leftovers')).body).toEqual([expect.objectContaining({ id: res.body.leftover.id })]);
    expect((await user.api.get('/api/cook-history')).body).toHaveLength(1);
  });

  it('keeps the plain cook log working and changes nothing on bad input', async () => {
    const { user, recipeId, fridgeChicken } = await tacoKitchen();

    const plain = await user.api.post('/api/cook-history').send({ recipe_id: recipeId, recipe_name: 'Chicken Tacos', servings_cooked: 2 });
    expect(plain.status).toBe(201);
    expect(plain.body).toMatchObject({ recipe_name: 'Chicken Tacos', servings_cooked: 2, deducted_count: 0, leftover: null });

    for (const bad of [
      { deductions: 'all' },
      { deductions: [{ deduct_quantity: 1 }] },
      { deductions: [{ pantry_id: fridgeChicken.id, deduct_quantity: -1 }] },
      { deductions: [{ pantry_id: fridgeChicken.id, remove_lot: 'yes' }] },
      { leftover: { servings: 0 } },
      { leftover: { servings: 1, storage_location: 'pantry' } },
      { leftover: { servings: 1, expiration_date: '2026-02-31' } },
    ]) {
      const res = await user.api.post('/api/cook-history').send({ recipe_id: recipeId, recipe_name: 'Chicken Tacos', ...bad });
      expect(res.status).toBe(400);
    }
    expect((await user.api.get('/api/cook-history')).body).toHaveLength(1);
    const lot = await pool.query('SELECT quantity FROM pantry WHERE id = $1', [fridgeChicken.id]);
    expect(lot.rows[0].quantity).toBe(1.5);
  });

  it("can't preview or deduct from another household", async () => {
    const { user, recipeId, fridgeChicken } = await tacoKitchen();
    const stranger = await signUp();

    expect((await stranger.api.post('/api/cook-history/preview-deduction').send({ recipe_id: recipeId })).status).toBe(404);
    expect((await stranger.api.post('/api/cook-history').send({ recipe_id: recipeId, recipe_name: 'Tacos' })).status).toBe(404);

    const res = await stranger.api.post('/api/cook-history').send({
      recipe_name: 'Something else',
      deductions: [{ pantry_id: fridgeChicken.id, remove_lot: true }],
    });
    expect(res.status).toBe(201);
    expect(res.body.deducted_count).toBe(0);
    const pantry = (await user.api.get('/api/pantry')).body;
    expect(pantry.some((p: { id: number }) => p.id === fridgeChicken.id)).toBe(true);
  });
});
