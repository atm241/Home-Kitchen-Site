// Receipt reconciliation, the personal price ledger, aisle orders, and
// Kroger aisle locations (against a local fake of the Kroger API).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import pool from '../src/config/database';
import { extractAisle, lookupPrice, resetKrogerToken } from '../src/services/krogerService';
import { getActiveStoreAdapter } from '../src/services/storeAdapter';
import { shiftDate } from '../src/utils/validate';
import { signUp, TestUser } from './helpers';

const LOCATION = 'TEST0019';
const WEEK = '2026-11-16';
const calls = { products: 0 };
const PRODUCTS: Record<string, unknown[]> = {
  bananas: [{
    productId: '19001', description: 'Fresh Bananas',
    aisleLocations: [{ description: 'PRODUCE', number: '1', side: 'L' }],
    items: [{ price: { regular: 0.69, promo: 0 }, size: '1 lb' }],
  }],
  'whole milk': [{
    productId: '19002', description: 'Kroger® Whole Milk',
    aisleLocations: [{ description: 'DAIRY' }],
    items: [{ price: { regular: 3.79, promo: 0 }, size: '1 gal' }],
  }],
};

let server: Server;
const today = () => new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  const fake = express();
  fake.post('/connect/oauth2/token', (_req, res) => res.json({ access_token: 'tok', expires_in: 1800 }));
  fake.get('/products', (req, res) => {
    calls.products++;
    res.json({ data: PRODUCTS[String(req.query['filter.term'])] || [] });
  });
  server = await new Promise<Server>((resolve) => {
    const s = fake.listen(0, '127.0.0.1', () => resolve(s));
  });
  process.env.KROGER_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.KROGER_CLIENT_ID = 'id';
  process.env.KROGER_CLIENT_SECRET = 'secret';
  resetKrogerToken();
});

afterAll(async () => {
  await pool.query('DELETE FROM kroger_price_cache WHERE location_id = $1', [LOCATION]);
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  await pool.query('DELETE FROM kroger_price_cache WHERE location_id = $1', [LOCATION]);
  calls.products = 0;
});

async function addToList(user: TestUser, name: string) {
  const res = await user.api.post('/api/grocery').send({ ingredient_name: name, quantity: 1, unit: 'unit', week_start_date: WEEK });
  expect(res.status).toBe(201);
  return res.body as { id: number; ingredient_id: number };
}

async function openListNames(user: TestUser): Promise<string[]> {
  const rows = await pool.query(
    `SELECT i.name FROM grocery_list gl JOIN ingredients i ON i.id = gl.ingredient_id
     WHERE gl.household_id = $1 AND gl.week_start_date = $2 AND NOT gl.is_purchased ORDER BY i.name`,
    [user.householdId, WEEK]
  );
  return rows.rows.map((r) => r.name);
}

describe('POST /api/pantry/reconcile-receipt', () => {
  it('saves the total, stocks the pantry, logs prices and checks off the list in one go', async () => {
    const user = await signUp();
    await addToList(user, 'eggs');
    const milk = await addToList(user, 'whole milk');
    await addToList(user, 'bananas');

    // A gallon already in the fridge with the same date: the new one merges into that lot.
    const lot = await user.api.post('/api/pantry').send({
      ingredient_id: milk.ingredient_id, quantity: 1, unit: 'gallon', storage_location: 'fridge', expiration_date: '2026-12-20',
    });
    expect(lot.status).toBe(201);

    const res = await user.api.post('/api/pantry/reconcile-receipt').send({
      store_name: "  Smith's  ",
      purchased_on: '2026-11-20',
      total: 13.7,
      week_start_date: WEEK,
      items: [
        { name: 'large eggs', quantity: 12, unit: 'count', price: 4.2, package_size: '12 ct', storage_location: 'fridge' },
        {
          ingredient_id: milk.ingredient_id, name: 'whole milk', quantity: 1, unit: 'gallon', price: 3.5,
          storage_location: 'fridge', expiration_date: '2026-12-20',
        },
        { name: 'paper towels', quantity: 1, price: 6, stock_pantry: false },
        { name: 'cilantro', quantity: 1, unit: 'bunch' },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      receipt_id: expect.any(Number),
      stocked_count: 3,
      priced_count: 3,
      checked_off_count: 2,
    });

    const receipt = await pool.query('SELECT total, store_name, to_char(purchased_on, \'YYYY-MM-DD\') AS d FROM grocery_receipts WHERE id = $1', [res.body.receipt_id]);
    expect(receipt.rows[0]).toMatchObject({ total: 13.7, store_name: "Smith's", d: '2026-11-20' });

    // "large eggs" matched the list's "eggs" by name; milk by ingredient id.
    expect(await openListNames(user)).toEqual(['bananas']);

    const pantry = (await user.api.get('/api/pantry')).body as Array<{ ingredient_name: string; quantity: string; unit: string }>;
    const milkLots = pantry.filter((p) => p.ingredient_name === 'whole milk');
    expect(milkLots).toHaveLength(1);
    expect(Number(milkLots[0].quantity)).toBe(2);
    expect(pantry.find((p) => p.ingredient_name === 'large eggs')).toMatchObject({ unit: 'count' });
    expect(pantry.some((p) => p.ingredient_name === 'paper towels')).toBe(false);

    const prices = await pool.query(
      `SELECT ingredient_name, ingredient_key, store_name, price, unit_price, package_size,
              to_char(observed_on, 'YYYY-MM-DD') AS observed_on, receipt_id
       FROM ingredient_price_history WHERE household_id = $1 ORDER BY ingredient_name`,
      [user.householdId]
    );
    expect(prices.rows).toHaveLength(3);
    expect(prices.rows[0]).toMatchObject({
      ingredient_name: 'large eggs', ingredient_key: 'egg', store_name: "Smith's", price: 4.2,
      unit_price: 0.35, package_size: '12 ct', observed_on: '2026-11-20', receipt_id: res.body.receipt_id,
    });
  });

  it('works without a total or a week, and labels an unnamed store "Receipt"', async () => {
    const user = await signUp();
    const res = await user.api.post('/api/pantry/reconcile-receipt').send({
      items: [{ name: 'butter', quantity: 0, unit: 'lb', price: 0 }],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ receipt_id: null, stocked_count: 1, priced_count: 1, checked_off_count: 0 });
    const row = (await pool.query('SELECT store_name, unit_price FROM ingredient_price_history WHERE household_id = $1', [user.householdId])).rows[0];
    expect(row).toEqual({ store_name: 'Receipt', unit_price: null });
  });

  it('rejects bad input before touching anything', async () => {
    const user = await signUp();
    const bad = async (body: unknown) => (await user.api.post('/api/pantry/reconcile-receipt').send(body as object)).status;
    expect(await bad({})).toBe(400);
    expect(await bad({ items: [{ name: '' }] })).toBe(400);
    expect(await bad({ items: [{ name: 'eggs', price: -1 }] })).toBe(400);
    expect(await bad({ items: [{ name: 'eggs', storage_location: 'garage' }] })).toBe(400);
    expect(await bad({ total: 'lots', items: [] })).toBe(400);
    expect(await bad({ week_start_date: '2026-02-31', items: [] })).toBe(400);
    expect(await bad({ items: [{ name: 'eggs', stock_pantry: 'no' }] })).toBe(400);
    expect((await pool.query('SELECT COUNT(*) FROM grocery_receipts WHERE household_id = $1', [user.householdId])).rows[0].count).toBe(0);
  });

  it('rolls everything back when any step fails', async () => {
    const user = await signUp();
    await addToList(user, 'eggs');
    // Make the price-ledger insert fail for one line, after the receipt and pantry writes.
    await pool.query(`
      CREATE OR REPLACE FUNCTION m2_test_fail_price() RETURNS trigger AS $$
      BEGIN
        IF NEW.ingredient_name = 'm2 boom' THEN RAISE EXCEPTION 'boom'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await pool.query(`
      CREATE TRIGGER m2_test_fail_price BEFORE INSERT ON ingredient_price_history
      FOR EACH ROW EXECUTE FUNCTION m2_test_fail_price()`);
    try {
      const res = await user.api.post('/api/pantry/reconcile-receipt').send({
        total: 9.99,
        week_start_date: WEEK,
        items: [{ name: 'eggs', quantity: 12, price: 4 }, { name: 'm2 boom', price: 1 }],
      });
      expect(res.status).toBe(500);
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS m2_test_fail_price ON ingredient_price_history');
      await pool.query('DROP FUNCTION IF EXISTS m2_test_fail_price()');
    }
    const counts = await pool.query(
      `SELECT (SELECT COUNT(*) FROM grocery_receipts WHERE household_id = $1) AS receipts,
              (SELECT COUNT(*) FROM pantry WHERE household_id = $1) AS lots,
              (SELECT COUNT(*) FROM ingredient_price_history WHERE household_id = $1) AS prices`,
      [user.householdId]
    );
    expect(counts.rows[0]).toEqual({ receipts: 0, lots: 0, prices: 0 });
    expect(await openListNames(user)).toEqual(['eggs']);
  });
});

describe('GET /api/stores/price-history', () => {
  it('shows the latest price next to the best recent one, newest observations first', async () => {
    const user = await signUp();
    const buy = (store: string, daysAgo: number, price: number, name = 'eggs') =>
      user.api.post('/api/pantry/reconcile-receipt').send({
        store_name: store,
        purchased_on: shiftDate(today(), -daysAgo),
        items: [{ name, quantity: 12, unit: 'count', price, stock_pantry: false }],
      });
    expect((await buy('Aldi', 400, 1.0)).status).toBe(201); // too old to count as "best"
    await buy('Costco', 10, 3.1, 'Large Eggs');
    await buy("Smith's", 2, 4.2);
    await buy("Smith's", 3, 2.5, 'butter');

    const res = await user.api.get('/api/stores/price-history');
    expect(res.status).toBe(200);
    expect(res.body.map((s: { ingredient_key: string }) => s.ingredient_key)).toEqual(['butter', 'egg']);
    const eggs = res.body[1];
    expect(eggs).toMatchObject({
      ingredient_name: 'eggs',
      latest_price: 4.2,
      latest_store: "Smith's",
      latest_on: shiftDate(today(), -2),
      best_price: 3.1,
      best_store: 'Costco',
    });
    expect(eggs.observations.map((o: { store_name: string }) => o.store_name)).toEqual(["Smith's", 'Costco', 'Aldi']);
    expect(eggs.observations[0]).toEqual({
      store_name: "Smith's", price: 4.2, unit: 'count', package_size: null, observed_on: shiftDate(today(), -2),
    });

    const filtered = await user.api.get('/api/stores/price-history?q=EGG');
    expect(filtered.body.map((s: { ingredient_key: string }) => s.ingredient_key)).toEqual(['egg']);
    expect((await user.api.get('/api/stores/price-history?q=%25')).body).toEqual([]);

    // Another household sees none of it.
    const other = await signUp();
    expect((await other.api.get('/api/stores/price-history')).body).toEqual([]);
  });
});

describe('/api/stores/aisle-order', () => {
  it('saves, cleans up, replaces and isolates a store walking order', async () => {
    const user = await signUp();
    expect((await user.api.get('/api/stores/aisle-order')).status).toBe(400);
    expect((await user.api.get("/api/stores/aisle-order?store=Smith's")).body).toEqual({ store_name: "Smith's", aisle_order: [] });

    expect((await user.api.put('/api/stores/aisle-order').send({ aisle_order: [] })).status).toBe(400);
    expect((await user.api.put('/api/stores/aisle-order').send({ store_name: "Smith's", aisle_order: 'Produce' })).status).toBe(400);
    expect((await user.api.put('/api/stores/aisle-order').send({ store_name: "Smith's", aisle_order: [1, 2] })).status).toBe(400);

    const saved = await user.api.put('/api/stores/aisle-order').send({
      store_name: " Smith's ",
      aisle_order: [' Produce ', 'Aisle 3', '', 'produce', 'DAIRY'],
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ store_name: "Smith's", aisle_order: ['Produce', 'Aisle 3', 'DAIRY'] });
    expect((await user.api.get("/api/stores/aisle-order?store=Smith's")).body.aisle_order).toEqual(['Produce', 'Aisle 3', 'DAIRY']);

    await user.api.put('/api/stores/aisle-order').send({ store_name: "Smith's", aisle_order: ['DAIRY', 'Produce'] });
    expect((await user.api.get("/api/stores/aisle-order?store=Smith's")).body.aisle_order).toEqual(['DAIRY', 'Produce']);

    const other = await signUp();
    expect((await other.api.get("/api/stores/aisle-order?store=Smith's")).body.aisle_order).toEqual([]);
  });
});

describe('Kroger aisle locations', () => {
  it('reads the aisle from aisleLocations', () => {
    expect(extractAisle({ aisleLocations: [{ number: '7', description: 'CEREAL' }] })).toBe('Aisle 7');
    expect(extractAisle({ aisleLocations: [{ number: 12 }] })).toBe('Aisle 12');
    expect(extractAisle({ aisleLocations: [{ description: 'PRODUCE' }] })).toBe('PRODUCE');
    expect(extractAisle({ aisleLocations: [null, {}, { description: ' ' }, { number: '4' }] })).toBe('Aisle 4');
    expect(extractAisle({ aisleLocations: { number: '9' } })).toBe('Aisle 9');
    expect(extractAisle({ aisleLocations: [] })).toBeNull();
    expect(extractAisle({})).toBeNull();
    expect(extractAisle(null)).toBeNull();
  });

  it('caches the aisle with the price and returns it on cache hits', async () => {
    expect(getActiveStoreAdapter()?.id).toBe('kroger');
    const first = await lookupPrice(LOCATION, 'bananas');
    expect(first).toMatchObject({ description: 'Fresh Bananas', price: 0.69, aisle: 'Aisle 1' });
    expect(calls.products).toBe(1);

    const cached = await pool.query('SELECT aisle FROM kroger_price_cache WHERE location_id = $1 AND term = $2', [LOCATION, 'bananas']);
    expect(cached.rows[0].aisle).toBe('Aisle 1');

    const second = await lookupPrice(LOCATION, 'bananas');
    expect(second).toMatchObject({ price: 0.69, aisle: 'Aisle 1' });
    expect(calls.products).toBe(1);
  });
});

describe('GET /api/stores/estimate with the price ledger', () => {
  async function shopper(withStore: boolean) {
    const user = await signUp();
    if (withStore) {
      expect((await user.api.put('/api/stores/mine').send({ locationId: LOCATION, name: "Smith's Sugar House" })).status).toBe(200);
    }
    await addToList(user, 'bananas');
    await addToList(user, 'whole milk');
    await addToList(user, 'eggs');
    await addToList(user, 'saffron');
    // Eggs were bought before at Costco; Kroger's fake carries none.
    await user.api.post('/api/pantry/reconcile-receipt').send({
      store_name: 'Costco', items: [{ name: 'large eggs', quantity: 24, price: 6.49, package_size: '24 ct', stock_pantry: false }],
    });
    return user;
  }

  it('prices from the store first and falls back to receipts, with aisles', async () => {
    const user = await shopper(true);
    const res = await user.api.get(`/api/stores/estimate?week_start_date=${WEEK}`);
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.items.map((i: { name: string }) => [i.name, i]));
    expect(byName.bananas).toMatchObject({ price: 0.69, aisle: 'Aisle 1', source: 'store', store_name: "Smith's Sugar House" });
    expect(byName['whole milk']).toMatchObject({ price: 3.79, aisle: 'DAIRY', source: 'store' });
    expect(byName.eggs).toMatchObject({
      price: 6.49, size: '24 ct', aisle: null, source: 'receipt', store_name: 'Costco', product: null, regular_price: null,
    });
    expect(byName.saffron).toMatchObject({ price: null, aisle: null, source: null, store_name: null });
    expect(res.body.total).toBeCloseTo(0.69 + 3.79 + 6.49, 2);
  });

  it('uses receipt prices alone when no store is chosen', async () => {
    const user = await shopper(false);
    const res = await user.api.get(`/api/stores/estimate?week_start_date=${WEEK}`);
    expect(res.status).toBe(200);
    expect(res.body.store).toBeNull();
    expect(calls.products).toBe(0);
    const byName = Object.fromEntries(res.body.items.map((i: { name: string }) => [i.name, i]));
    expect(byName.eggs).toMatchObject({ price: 6.49, source: 'receipt', store_name: 'Costco' });
    expect(byName.bananas).toMatchObject({ price: null, source: null });
    expect(res.body.total).toBe(6.49);
  });
});
