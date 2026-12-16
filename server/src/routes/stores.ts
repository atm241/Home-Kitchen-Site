// The household's grocery store, shelf-price estimates for the list, prices
// from its own receipts, and its walking order for each store's aisles.
import express, { Request, Response } from 'express';
import pool from '../config/database';
import { isDate } from '../utils/validate';
import { KrogerError, findStores, krogerConfigured, priceItems } from '../services/krogerService';
import { getActiveStoreAdapter, StorePricedItem } from '../services/storeAdapter';
import { getHouseholdPriceSummary, getLatestLedgerPrices, LedgerPrice } from '../services/priceLedger';
import { pantryKey } from '../services/pantryMatch';
import { triggerPricePrefetch } from '../services/pricePrefetch';
import { shoppingTerm } from '../services/shoppingTerm';

const MAX_AISLES = 200;
const MAX_AISLE_NAME = 100;
const MAX_STORE_NAME = 100;

const router = express.Router();

function sendError(res: Response, error: unknown, fallback: string) {
  if (error instanceof KrogerError) return res.status(error.status).json({ error: error.message });
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
}

async function householdStore(householdId: number) {
  const result = await pool.query(
    'SELECT kroger_location_id, kroger_store_name FROM households WHERE id = $1',
    [householdId]
  );
  const row = result.rows[0];
  return row?.kroger_location_id ? { locationId: row.kroger_location_id as string, name: row.kroger_store_name as string } : null;
}

// Whether store prices are available, and which store this household uses.
router.get('/status', async (req: Request, res: Response) => {
  try {
    res.json({ configured: krogerConfigured(), store: await householdStore(req.householdId!) });
  } catch (error) {
    sendError(res, error, 'Failed to load store settings');
  }
});

router.get('/search', async (req: Request, res: Response) => {
  const zip = String(req.query.zip || '').trim();
  if (!/^\d{5}$/.test(zip)) return res.status(400).json({ error: 'Enter a 5-digit ZIP code' });
  try {
    res.json(await findStores(zip));
  } catch (error) {
    sendError(res, error, 'Failed to search stores');
  }
});

router.put('/mine', async (req: Request, res: Response) => {
  const { locationId, name } = req.body || {};
  if (typeof locationId !== 'string' || !/^[0-9A-Za-z]{1,20}$/.test(locationId)) {
    return res.status(400).json({ error: 'Invalid store' });
  }
  const storeName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : 'My store';
  try {
    await pool.query(
      'UPDATE households SET kroger_location_id = $1, kroger_store_name = $2 WHERE id = $3',
      [locationId, storeName, req.householdId]
    );
    // Price the cookbook at the new store now, not at the next scheduled run.
    triggerPricePrefetch();
    res.json({ store: { locationId, name: storeName } });
  } catch (error) {
    sendError(res, error, 'Failed to save store');
  }
});

router.delete('/mine', async (req: Request, res: Response) => {
  try {
    await pool.query(
      'UPDATE households SET kroger_location_id = NULL, kroger_store_name = NULL WHERE id = $1',
      [req.householdId]
    );
    res.json({ store: null });
  } catch (error) {
    sendError(res, error, 'Failed to clear store');
  }
});

// Estimated cost of what's still unchecked on this week's list: one package
// of each distinct best-matching product, at the household's store. A rough
// guide for staying on budget, not a quote — package sizes rarely line up
// with recipe amounts. Items the store can't price (or every item, when no
// store is set up) fall back to the last price on the household's receipts.
router.get('/estimate', async (req: Request, res: Response) => {
  const week = String(req.query.week_start_date || '');
  if (!isDate(week)) return res.status(400).json({ error: 'week_start_date (YYYY-MM-DD) is required' });
  try {
    const householdId = req.householdId!;
    const store = await householdStore(householdId);
    const list = await pool.query(
      `SELECT gl.id, i.name FROM grocery_list gl JOIN ingredients i ON i.id = gl.ingredient_id
       WHERE gl.household_id = $1 AND gl.week_start_date = $2 AND NOT COALESCE(gl.is_purchased, false)
       ORDER BY i.name`,
      [householdId, week]
    );
    const rows: Array<{ id: number; name: string }> = list.rows;

    const adapter = getActiveStoreAdapter();
    const priced: StorePricedItem[] = adapter && store
      ? await adapter.priceItems(store.locationId, rows)
      : rows.map((row) => ({ ...row, match: null }));
    const ledger: Map<string, LedgerPrice> = priced.some((item) => !item.match)
      ? await getLatestLedgerPrices(householdId)
      : new Map();

    // One package per distinct product: two recipes that both list honey
    // still mean one jar, so duplicates on the list count once.
    const seen = new Set<string>();
    let total = 0;
    const items = priced.map((item) => {
      const match = item.match;
      const key = pantryKey(item.name);
      const paid = match ? undefined : ledger.get(key);
      const product = match ? `store:${match.productId}` : paid ? `receipt:${key}` : null;
      if (product && !seen.has(product)) {
        seen.add(product);
        total += match ? match.price : paid!.price;
      }
      return {
        id: item.id,
        name: item.name,
        product: match?.description ?? null,
        size: match?.size ?? paid?.package_size ?? null,
        price: match?.price ?? paid?.price ?? null,
        regular_price: match?.regularPrice ?? null,
        aisle: match?.aisle ?? null,
        source: match ? 'store' : paid ? 'receipt' : null,
        store_name: match ? store?.name ?? null : paid?.store_name ?? null,
      };
    });

    res.json({ store, total: Math.round(total * 100) / 100, items });
  } catch (error) {
    sendError(res, error, 'Failed to estimate prices');
  }
});

// What the household has paid for things, from its receipts: latest and
// best price per ingredient. ?q= narrows it to names containing the text.
router.get('/price-history', async (req: Request, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  try {
    res.json(await getHouseholdPriceSummary(req.householdId!, q));
  } catch (error) {
    sendError(res, error, 'Failed to load price history');
  }
});

function storeNameParam(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && name.length <= MAX_STORE_NAME ? name : null;
}

// The order the household walks a store's aisles in, for sorting the list.
router.get('/aisle-order', async (req: Request, res: Response) => {
  const storeName = storeNameParam(req.query.store);
  if (!storeName) return res.status(400).json({ error: `store is required (at most ${MAX_STORE_NAME} characters)` });
  try {
    const result = await pool.query(
      'SELECT aisle_order FROM store_aisle_orders WHERE household_id = $1 AND store_name = $2',
      [req.householdId, storeName]
    );
    res.json({ store_name: storeName, aisle_order: result.rows[0]?.aisle_order ?? [] });
  } catch (error) {
    sendError(res, error, 'Failed to load aisle order');
  }
});

router.put('/aisle-order', async (req: Request, res: Response) => {
  const storeName = storeNameParam(req.body?.store_name);
  if (!storeName) return res.status(400).json({ error: `store_name is required (at most ${MAX_STORE_NAME} characters)` });
  const raw = req.body?.aisle_order;
  if (!Array.isArray(raw) || raw.length > MAX_AISLES ||
      raw.some((a) => typeof a !== 'string' || a.trim().length > MAX_AISLE_NAME)) {
    return res.status(400).json({
      error: `aisle_order must be a list of at most ${MAX_AISLES} aisle names (each at most ${MAX_AISLE_NAME} characters)`,
    });
  }
  // Blank entries are dropped and repeats keep their first position.
  const seen = new Set<string>();
  const aisleOrder: string[] = [];
  for (const aisle of raw as string[]) {
    const name = aisle.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    aisleOrder.push(name);
  }
  try {
    await pool.query(
      `INSERT INTO store_aisle_orders (household_id, store_name, aisle_order, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (household_id, store_name)
       DO UPDATE SET aisle_order = EXCLUDED.aisle_order, updated_at = CURRENT_TIMESTAMP`,
      [req.householdId, storeName, aisleOrder]
    );
    res.json({ store_name: storeName, aisle_order: aisleOrder });
  } catch (error) {
    sendError(res, error, 'Failed to save aisle order');
  }
});

// Estimate each scheduled recipe as one package of each distinct matched
// ingredient, matching the grocery-list estimate's package-based approach.
router.get('/recipe-estimates', async (req: Request, res: Response) => {
  const week = String(req.query.week_start_date || '');
  if (!isDate(week)) return res.status(400).json({ error: 'week_start_date (YYYY-MM-DD) is required' });
  try {
    const store = await householdStore(req.householdId!);
    if (!krogerConfigured() || !store) {
      return res.json({ configured: krogerConfigured(), store, items: [] });
    }

    const meals = await pool.query(
      `SELECT sm.id AS meal_id, sm.recipe_id, r.servings AS recipe_servings,
              ri.ingredient_id, i.name
       FROM scheduled_meals sm
       JOIN recipes r ON r.id = sm.recipe_id AND r.household_id = sm.household_id
       LEFT JOIN recipe_ingredients ri ON ri.recipe_id = r.id
       LEFT JOIN ingredients i ON i.id = ri.ingredient_id
       WHERE sm.household_id = $1 AND sm.meal_date BETWEEN $2::date AND $2::date + 6
       ORDER BY sm.id, ri.ingredient_id`,
      [req.householdId, week]
    );

    const ingredientItems = new Map<number, { id: number; name: string }>();
    for (const row of meals.rows) {
      if (row.ingredient_id && row.name && shoppingTerm(row.name)) {
        ingredientItems.set(Number(row.ingredient_id), { id: Number(row.ingredient_id), name: row.name });
      }
    }
    const priced = await priceItems(store.locationId, Array.from(ingredientItems.values()));
    const matchesById = new Map(priced.map((item) => [item.id, item.match]));

    const byMeal = new Map<number, {
      recipe_id: number;
      recipe_servings: number;
      products: Set<string>;
      cost: number;
      priced_ingredients: number;
      unpriced_ingredients: number;
    }>();
    for (const row of meals.rows) {
      const mealId = Number(row.meal_id);
      const estimate = byMeal.get(mealId) ?? {
        recipe_id: Number(row.recipe_id),
        recipe_servings: Math.max(1, Number(row.recipe_servings) || 1),
        products: new Set<string>(),
        cost: 0,
        priced_ingredients: 0,
        unpriced_ingredients: 0,
      };
      if (row.ingredient_id && row.name && shoppingTerm(row.name)) {
        const match = matchesById.get(Number(row.ingredient_id));
        if (match) {
          estimate.priced_ingredients++;
          if (!estimate.products.has(match.productId)) {
            estimate.products.add(match.productId);
            estimate.cost += match.price;
          }
        } else {
          estimate.unpriced_ingredients++;
        }
      }
      byMeal.set(mealId, estimate);
    }

    res.json({
      configured: true,
      store,
      items: Array.from(byMeal, ([meal_id, estimate]) => ({
        meal_id,
        recipe_id: estimate.recipe_id,
        recipe_servings: estimate.recipe_servings,
        estimated_cost: estimate.priced_ingredients
          ? Math.round(estimate.cost * 100) / 100
          : null,
        priced_ingredients: estimate.priced_ingredients,
        unpriced_ingredients: estimate.unpriced_ingredients,
      })),
    });
  } catch (error) {
    sendError(res, error, 'Failed to estimate recipe prices');
  }
});

export default router;
