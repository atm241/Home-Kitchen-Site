// The household's grocery store and shelf-price estimates for the list.
import express, { Request, Response } from 'express';
import pool from '../config/database';
import { isDate } from '../utils/validate';
import { KrogerError, findStores, krogerConfigured, priceItems } from '../services/krogerService';
import { triggerPricePrefetch } from '../services/pricePrefetch';
import { shoppingTerm } from '../services/shoppingTerm';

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
// with recipe amounts.
router.get('/estimate', async (req: Request, res: Response) => {
  const week = String(req.query.week_start_date || '');
  if (!isDate(week)) return res.status(400).json({ error: 'week_start_date (YYYY-MM-DD) is required' });
  try {
    const store = await householdStore(req.householdId!);
    if (!krogerConfigured() || !store) return res.json({ store, total: 0, items: [] });

    const list = await pool.query(
      `SELECT gl.id, i.name FROM grocery_list gl JOIN ingredients i ON i.id = gl.ingredient_id
       WHERE gl.household_id = $1 AND gl.week_start_date = $2 AND NOT COALESCE(gl.is_purchased, false)
       ORDER BY i.name`,
      [req.householdId, week]
    );
    const priced = await priceItems(store.locationId, list.rows);
    // One package per distinct product: two recipes that both list honey
    // still mean one jar, so duplicates on the list count once.
    const seen = new Set<string>();
    const total = priced.reduce((sum, item) => {
      if (!item.match || seen.has(item.match.productId)) return sum;
      seen.add(item.match.productId);
      return sum + item.match.price;
    }, 0);
    res.json({
      store,
      total: Math.round(total * 100) / 100,
      items: priced.map((item) => ({
        id: item.id,
        name: item.name,
        product: item.match?.description ?? null,
        size: item.match?.size ?? null,
        price: item.match?.price ?? null,
        regular_price: item.match?.regularPrice ?? null,
      })),
    });
  } catch (error) {
    sendError(res, error, 'Failed to estimate prices');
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
