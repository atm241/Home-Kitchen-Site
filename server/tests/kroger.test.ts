// Store prices, against a local fake of the Kroger API.
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import pool from '../src/config/database';
import { priceItems, findStores, resetKrogerToken } from '../src/services/krogerService';
import { createRecipe, signUp } from './helpers';
import { prefetchLocation, termsToFetch } from '../src/services/pricePrefetch';
import { loadContext } from '../src/services/mealPlanner';

const LOCATION = 'TEST0001';
const calls = { token: 0, products: 0 };
const PRODUCTS: Record<string, unknown[]> = {
  'kosher salt': [
    { productId: '1', description: "Lay's Salted Potato Chips", items: [{ price: { regular: 3.99, promo: 0 }, size: '8 oz' }] },
    { productId: '2', description: 'Morton Kosher Salt', items: [{ price: { regular: 4.49, promo: 0 }, size: '3 lb' }] },
  ],
  strawberries: [
    { productId: '3', description: 'Fresh Strawberries', items: [{ price: { regular: 4.99, promo: 2.99 }, size: '1 lb' }] },
  ],
  lemons: [{ productId: '4', description: 'Lemons', items: [{ price: { regular: 0.79, promo: 0 }, size: '1 ct' }] }],
  // Kroger returns something for most searches; this must not be used as a match.
  'dry vermouth': [{ productId: '5', description: 'Mezzetta Spanish Queen Martini Olives', items: [{ price: { regular: 7.49, promo: 0 }, size: '10 oz' }] }],
  garlic: [{ productId: '6', description: 'Fresh Garlic', items: [{ price: { regular: 0.69, promo: 0 }, size: '1 ct' }] }],
  'green onions': [
    { productId: '7', description: "Dolly Parton's Shrimp & Grits With Cheese Topping & Green Onions", items: [{ price: { regular: 4.49, promo: 0 }, size: '11 oz' }] },
    { productId: '8', description: 'Green Onions', items: [{ price: { regular: 0.99, promo: 0 }, size: '1 bunch' }] },
  ],
  'sweet paprika': [
    { productId: '10', description: 'McCormick® Sweet Paprika Seasoning Blend Jar', items: [{ price: { regular: 5.49, promo: 0 }, size: '2 oz' }] },
    { productId: '11', description: 'Kroger® Sweet Paprika', items: [{ price: { regular: 2.49, promo: 0 }, size: '2 oz' }] },
  ],
  'dry white wine': [
    { productId: '12', description: 'Dash of That™ Stemless White Wine Glasses', categories: ['Kitchen'], items: [{ price: { regular: 9.99, promo: 0 }, size: '4 ct' }] },
  ],
  'potato gnocchi': [{ productId: '9', description: 'Private Selection® with Potato Italian Gnocchi', items: [{ price: { regular: 1.99, promo: 0 }, size: '16 oz' }] }],
};

let server: Server;

beforeAll(async () => {
  const fake = express();
  fake.post('/connect/oauth2/token', (req, res) => {
    calls.token++;
    if (req.headers.authorization !== 'Basic ' + Buffer.from('id:secret').toString('base64')) return res.status(401).end();
    res.json({ access_token: 'tok', expires_in: 1800 });
  });
  fake.get('/locations', (_req, res) => {
    res.json({ data: [{ locationId: LOCATION, chain: 'SMITHS', name: "Smith's Sugar House", address: { addressLine1: '1 Main St', city: 'Salt Lake City', state: 'UT' } }] });
  });
  fake.get('/products', (req, res) => {
    calls.products++;
    if (req.headers.authorization !== 'Bearer tok') return res.status(401).end();
    res.json({ data: PRODUCTS[String(req.query['filter.term'])] || [] });
  });
  server = await new Promise<Server>((resolve) => {
    const s = fake.listen(0, '127.0.0.1', () => resolve(s));
  });
  process.env.KROGER_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.KROGER_CLIENT_ID = 'id';
  process.env.KROGER_CLIENT_SECRET = 'secret';
});

afterAll(async () => {
  await pool.query('DELETE FROM kroger_price_cache WHERE location_id = $1', [LOCATION]);
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  await pool.query('DELETE FROM kroger_price_cache WHERE location_id = $1', [LOCATION]);
  calls.token = 0;
  calls.products = 0;
  resetKrogerToken();
});

describe('krogerService', () => {
  it('finds stores near a ZIP code', async () => {
    const stores = await findStores('84106');
    expect(stores[0]).toMatchObject({ locationId: LOCATION, name: "Smith's Sugar House" });
    expect(stores[0].address).toContain('Salt Lake City');
  });

  it('picks relevant products, uses sale prices, and caches hits and misses', async () => {
    const items = [
      { id: 1, name: 'Kosher Salt' },
      { id: 2, name: 'strawberries' },
      { id: 3, name: 'dragonfruit powder' },
      { id: 4, name: 'ok' },
    ];
    const first = await priceItems(LOCATION, items);
    expect(first[0].match).toMatchObject({ description: 'Morton Kosher Salt', price: 4.49 });
    expect(first[1].match).toMatchObject({ price: 2.99, regularPrice: 4.99 });
    expect(first[2].match).toBeNull();
    expect(first[3].match).toBeNull(); // too short to search
    expect(calls).toEqual({ token: 1, products: 3 });

    const second = await priceItems(LOCATION, items);
    expect(calls.products).toBe(3);
    expect(second[1].match).toMatchObject({ price: 2.99, regularPrice: 4.99 });
  });

  it('cleans recipe text before searching, and never prices a product that does not match', async () => {
    const [garlic, vermouth] = await priceItems(LOCATION, [
      { id: 1, name: 'to 10 cloves garlic, peeled' },
      { id: 2, name: 'dry vermouth' },
    ]);
    expect(garlic.match).toMatchObject({ description: 'Fresh Garlic', price: 0.69 });
    expect(vermouth.match).toBeNull();
  });

  it('retries a long search that finds nothing, and prefers the closest product name', async () => {
    const [paprika] = await priceItems(LOCATION, [{ id: 1, name: 'ground sweet or smoked paprika' }]);
    expect(paprika.match).toMatchObject({ description: 'Kroger® Sweet Paprika', price: 2.49 });
  });

  it('never prices a non-food product', async () => {
    const [wine] = await priceItems(LOCATION, [{ id: 1, name: 'dry white wine or broth' }]);
    expect(wine.match).toBeNull();
  });

  it('skips products where the item is only a flavor or topping', async () => {
    const [scallions, gnocchi] = await priceItems(LOCATION, [
      { id: 1, name: 'scallions, thinly sliced' },
      { id: 2, name: '(12- to 18-ounce) package shelf-stable potato gnocchi' },
    ]);
    expect(scallions.match).toMatchObject({ description: 'Green Onions', price: 0.99 });
    expect(gnocchi.match).toMatchObject({ price: 1.99 });
  });

  it('reports rejected credentials plainly', async () => {
    process.env.KROGER_CLIENT_SECRET = 'wrong';
    resetKrogerToken();
    await expect(findStores('84106')).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/credentials/) });
    process.env.KROGER_CLIENT_SECRET = 'secret';
  });
});

describe('/api/stores', () => {
  it('lets a household pick a store and estimates the unchecked list', async () => {
    const user = await signUp();
    expect((await user.api.get('/api/stores/status')).body).toEqual({ configured: true, store: null });
    expect((await user.api.get('/api/stores/search?zip=abc')).status).toBe(400);

    const found = await user.api.get('/api/stores/search?zip=84106');
    expect(found.body[0].locationId).toBe(LOCATION);
    expect((await user.api.put('/api/stores/mine').send({ locationId: LOCATION, name: "Smith's Sugar House" })).status).toBe(200);

    const week = '2026-11-16';
    await user.api.post('/api/grocery').send({ ingredient_name: 'strawberries', quantity: 1, unit: 'unit', week_start_date: week });
    const lemons = await user.api.post('/api/grocery').send({ ingredient_name: 'lemons', quantity: 3, unit: 'unit', week_start_date: week });
    await user.api.post('/api/grocery').send({ ingredient_name: 'kosher salt', quantity: 1, unit: 'unit', week_start_date: week });
    // A second line for the same product (from another recipe) is one jar, not two.
    await user.api.post('/api/grocery').send({ ingredient_name: 'kosher salt, plus more to taste', quantity: 1, unit: 'unit', week_start_date: week });

    let estimate = (await user.api.get(`/api/stores/estimate?week_start_date=${week}`)).body;
    expect(estimate.store.name).toBe("Smith's Sugar House");
    expect(estimate.total).toBeCloseTo(2.99 + 0.79 + 4.49, 2);

    await user.api.patch(`/api/grocery/${lemons.body.id}/purchase`).send({ is_purchased: true });
    estimate = (await user.api.get(`/api/stores/estimate?week_start_date=${week}`)).body;
    expect(estimate.total).toBeCloseTo(2.99 + 4.49, 2);
    expect(estimate.items.map((i: { name: string }) => i.name)).not.toContain('lemons');
  });

  it('estimates each planned recipe from its matched ingredient packages', async () => {
    const user = await signUp();
    await user.api.put('/api/stores/mine').send({ locationId: LOCATION, name: "Smith's Sugar House" });
    const week = '2026-11-16';
    const recipeId = await createRecipe(user, 'Recipe price test');

    const ingredients: Array<{ id: number }> = [];
    for (const name of ['strawberries', 'lemons', 'kosher salt']) {
      const result = await pool.query(
        `INSERT INTO ingredients (household_id, name, category)
         VALUES ($1, $2, 'Other') RETURNING id`,
        [user.householdId, name]
      );
      ingredients.push(result.rows[0]);
    }
    for (const ingredient of ingredients) {
      await pool.query(
        'INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, unit) VALUES ($1, $2, 1, $3)',
        [recipeId, ingredient.id, 'unit']
      );
    }
    await pool.query(
      `INSERT INTO scheduled_meals (household_id, recipe_id, meal_date, meal_type, servings)
       VALUES ($1, $2, $3, 'dinner', 2)`,
      [user.householdId, recipeId, week]
    );

    const response = await user.api.get(`/api/stores/recipe-estimates?week_start_date=${week}`);
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toMatchObject({
      recipe_id: recipeId,
      recipe_servings: 2,
      estimated_cost: 8.27,
      priced_ingredients: 3,
      unpriced_ingredients: 2,
    });
  });

  it('rejects a malformed store id', async () => {
    const user = await signUp();
    expect((await user.api.put('/api/stores/mine').send({ locationId: "1'; DROP TABLE x;--" })).status).toBe(400);
  });
});

describe('price prefetch', () => {
  const PREFETCH_LOCATION = 'TEST0002';

  async function cookbookAtStore() {
    const user = await signUp();
    await pool.query('UPDATE households SET kroger_location_id = $1 WHERE id = $2', [PREFETCH_LOCATION, user.householdId]);
    const res = await user.api.post('/api/recipes').send({
      name: 'Garlic lemon beans',
      servings: 2,
      instructions: 'Cook.',
      ingredients: [
        { name: 'lemons', quantity: 2, unit: 'whole' },
        { name: 'garlic cloves, minced', quantity: 3, unit: 'clove' },
        { name: 'dragonfruit powder', quantity: 1, unit: 'tablespoon' },
      ],
    });
    expect(res.status).toBe(201);
    return user;
  }

  const age = (term: string, days: number) => pool.query(
    `UPDATE kroger_price_cache SET fetched_at = CURRENT_TIMESTAMP - ($3 * INTERVAL '1 day')
     WHERE location_id = $1 AND term = $2`,
    [PREFETCH_LOCATION, term, days]
  );

  beforeEach(async () => {
    await pool.query('DELETE FROM kroger_price_cache WHERE location_id = $1', [PREFETCH_LOCATION]);
    await pool.query('UPDATE households SET kroger_location_id = NULL WHERE kroger_location_id = $1', [PREFETCH_LOCATION]);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM kroger_price_cache WHERE location_id = $1', [PREFETCH_LOCATION]);
    await pool.query('UPDATE households SET kroger_location_id = NULL WHERE kroger_location_id = $1', [PREFETCH_LOCATION]);
  });

  it('prices cookbook ingredients ahead of time, so the planner has them', async () => {
    const user = await cookbookAtStore();
    const first = await prefetchLocation(PREFETCH_LOCATION, { pauseMs: 0 });
    expect(first).toMatchObject({ looked_up: 3, found: 2, failed: 0, remaining: 0 });
    expect(calls.products).toBe(3);

    const ctx = await loadContext(user.householdId, '2026-12-01', '2026-12-07');
    expect(ctx.ingredientPrices.get('lemon')).toMatchObject({ price: 0.79 });
    expect(ctx.ingredientPrices.get('garlic')).toMatchObject({ price: 0.69 });

    // Nothing is stale, so a second run makes no calls.
    expect(await prefetchLocation(PREFETCH_LOCATION, { pauseMs: 0 })).toMatchObject({ looked_up: 0 });
    expect(calls.products).toBe(3);
  });

  it('renews prices before they expire and retries misses only after two weeks', async () => {
    await cookbookAtStore();
    await prefetchLocation(PREFETCH_LOCATION, { pauseMs: 0 });
    await age('lemons', 2.5);
    await age('dragonfruit powder', 5);
    expect((await termsToFetch(PREFETCH_LOCATION)).map((t) => t.term)).toEqual(['lemons']);

    await age('dragonfruit powder', 15);
    // Oldest first.
    expect((await termsToFetch(PREFETCH_LOCATION)).map((t) => t.term)).toEqual(['dragonfruit powder', 'lemons']);
    const before = calls.products;
    expect(await prefetchLocation(PREFETCH_LOCATION, { pauseMs: 0 })).toMatchObject({ looked_up: 2 });
    expect(calls.products).toBe(before + 2);
    expect(await termsToFetch(PREFETCH_LOCATION)).toEqual([]);
  });

  it('stays under its per-run limit and leaves the rest for later', async () => {
    await cookbookAtStore();
    expect(await prefetchLocation(PREFETCH_LOCATION, { max: 1, pauseMs: 0 })).toMatchObject({ looked_up: 1, remaining: 2 });
    expect(await termsToFetch(PREFETCH_LOCATION)).toHaveLength(2);
  });

  it('stops at once when Kroger rejects the credentials', async () => {
    await cookbookAtStore();
    process.env.KROGER_CLIENT_SECRET = 'wrong';
    resetKrogerToken();
    try {
      const r = await prefetchLocation(PREFETCH_LOCATION, { pauseMs: 0 });
      expect(r.looked_up).toBe(0);
      expect(r.stopped).toMatch(/credentials/);
      // Two workers each fail once before seeing the stop.
      expect(r.failed).toBeLessThanOrEqual(2);
    } finally {
      process.env.KROGER_CLIENT_SECRET = 'secret';
    }
  });
});
