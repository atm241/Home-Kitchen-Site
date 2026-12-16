import express, { Request, Response } from 'express';
import pool, { releaseClient } from '../config/database';
import { intInRange, isDate } from '../utils/validate';
import { belongsToHousehold } from '../utils/ownership';
import { categorizeIngredient } from '../services/ingredientCategorizer';
import { findRecipesByIngredients } from '../services/spoonacularService';
import { findIngredientCombos } from '../services/ingredientRecommender';
import { createPantrySignature } from '../utils/pantrySignature';
import { cacheExpiry } from '../utils/recommendationCache';
import { getExpirationDate } from '../services/shelfLife';
import { displayName } from '../services/shoppingTerm';
import { pantryMultiMatcher, PantryRow } from '../services/pantryMatch';
import { convertQuantityForNames } from '../services/unitConversion';
import { inferStorageLocation } from '../services/storageLocation';
import { recordEvent } from '../services/kitchenEvents';
import { syncPlanGroceryList } from '../services/planGrocery';
import { syncOnSuccess } from '../services/householdEvents';

// Each row also carries display_name, a tidy name for the list ("c. heavy
// cream" -> "Heavy cream"). ingredient_name stays the recipe's full line.
const withDisplayName = <T extends { ingredient_name: string }>(row: T) => ({
  ...row,
  display_name: displayName(row.ingredient_name),
});

const router = express.Router();

// Every change here updates the list on the household's other phones;
// stocking the pantry from it updates their pantry too.
router.use(syncOnSuccess((req) => req.path === '/add-to-pantry' ? ['grocery', 'pantry'] : 'grocery'));

// Get grocery list for a specific week
router.get('/', async (req: Request, res: Response) => {
  try {
    const { week_start_date } = req.query;

    if (!isDate(week_start_date)) {
      return res.status(400).json({ error: 'week_start_date (YYYY-MM-DD) is required' });
    }

    const result = await pool.query(`
      SELECT gl.*, i.name as ingredient_name, i.category, gp.price as store_price
      FROM grocery_list gl
      JOIN ingredients i ON gl.ingredient_id = i.id
      LEFT JOIN grocery_prices gp ON i.id = gp.ingredient_id AND gp.store_name = 'Smiths' AND gp.household_id = gl.household_id
      WHERE gl.week_start_date = $1 AND gl.household_id = $2
      ORDER BY i.category, i.name
    `, [week_start_date, req.householdId]);

    res.json(result.rows.map(withDisplayName));
  } catch (error) {
    console.error('Error fetching grocery list:', error);
    res.status(500).json({ error: 'Failed to fetch grocery list' });
  }
});

// Generate grocery list from scheduled meals
router.post('/generate', async (req: Request, res: Response) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const householdId = req.householdId!;

    const { week_start_date, week_end_date } = req.body;

    if (!isDate(week_start_date) || !isDate(week_end_date)) {
      return res.status(400).json({ error: 'week_start_date and week_end_date are required' });
    }

    // Get all scheduled meals for the week
    const mealsResult = await client.query(`
      SELECT sm.recipe_id, sm.servings
      FROM scheduled_meals sm
      WHERE sm.meal_date >= $1 AND sm.meal_date <= $2 AND sm.household_id = $3
    `, [week_start_date, week_end_date, householdId]);

    await syncPlanGroceryList(client, householdId, mealsResult.rows, week_start_date);

    await client.query('COMMIT');

    // Fetch and return the generated list
    const generatedList = await pool.query(`
      SELECT gl.*, i.name as ingredient_name, i.category, gp.price as store_price
      FROM grocery_list gl
      JOIN ingredients i ON gl.ingredient_id = i.id
      LEFT JOIN grocery_prices gp ON i.id = gp.ingredient_id AND gp.store_name = 'Smiths' AND gp.household_id = gl.household_id
      WHERE gl.week_start_date = $1 AND gl.household_id = $2
      ORDER BY i.category, i.name
    `, [week_start_date, householdId]);

    res.json(generatedList.rows.map(withDisplayName));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error generating grocery list:', error);
    res.status(500).json({ error: 'Failed to generate grocery list' });
  } finally {
    await releaseClient(client);
  }
});

// Add manual grocery item
router.post('/', async (req: Request, res: Response) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const householdId = req.householdId;

    const { ingredient_name, quantity, unit, week_start_date } = req.body;

    if (!ingredient_name || !isDate(week_start_date)) {
      return res.status(400).json({ error: 'ingredient_name and week_start_date are required' });
    }

    // Find or create ingredient
    let ingredientResult = await client.query(
      'SELECT id FROM ingredients WHERE LOWER(name) = LOWER($1) AND household_id = $2',
      [ingredient_name, householdId]
    );

    let ingredientId;
    if (ingredientResult.rows.length === 0) {
      // Create new ingredient with AI-powered categorization
      const category = await categorizeIngredient(ingredient_name);
      const newIngredient = await client.query(
        'INSERT INTO ingredients (household_id, name, category) VALUES ($1, $2, $3) RETURNING id',
        [householdId, ingredient_name, category]
      );
      ingredientId = newIngredient.rows[0].id;
    } else {
      ingredientId = ingredientResult.rows[0].id;
    }

    // Get price from grocery_prices
    const priceResult = await client.query(`
      SELECT price FROM grocery_prices
      WHERE ingredient_id = $1 AND store_name = 'Smiths' AND household_id = $2
      ORDER BY last_updated DESC
      LIMIT 1
    `, [ingredientId, householdId]);

    const estimatedPrice = priceResult.rows[0]?.price || 0;

    // Insert into grocery list
    const groceryItemResult = await client.query(`
      INSERT INTO grocery_list (household_id, ingredient_id, quantity, unit, estimated_price, week_start_date, is_purchased)
      VALUES ($1, $2, $3, $4, $5, $6, false)
      RETURNING *
    `, [householdId, ingredientId, quantity || 1, unit || 'unit', estimatedPrice, week_start_date]);

    await client.query('COMMIT');

    // Fetch the complete item with ingredient details
    const result = await pool.query(`
      SELECT gl.*, i.name as ingredient_name, i.category, gp.price as store_price
      FROM grocery_list gl
      JOIN ingredients i ON gl.ingredient_id = i.id
      LEFT JOIN grocery_prices gp ON i.id = gp.ingredient_id AND gp.store_name = 'Smiths' AND gp.household_id = gl.household_id
      WHERE gl.id = $1
    `, [groceryItemResult.rows[0].id]);

    res.status(201).json(withDisplayName(result.rows[0]));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error adding grocery item:', error);
    res.status(500).json({ error: 'Failed to add grocery item' });
  } finally {
    await releaseClient(client);
  }
});

// Add recipe ingredients to grocery list
router.post('/from-recipe', async (req: Request, res: Response) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const householdId = req.householdId;

    // ingredient_names (optional): only add these, e.g. just what the pantry is missing.
    const { recipe_id, week_start_date, servings, ingredient_names } = req.body;
    const onlyNames: Set<string> | null = Array.isArray(ingredient_names)
      ? new Set(ingredient_names.filter((n: unknown) => typeof n === 'string').map((n: string) => n.toLowerCase()))
      : null;

    const servingsWanted = servings === undefined || servings === null ? null : intInRange(servings, 1, 100);
    if (intInRange(recipe_id, 1, 2147483647) === null || !isDate(week_start_date) ||
        (servings !== undefined && servings !== null && servingsWanted === null)) {
      return res.status(400).json({ error: 'recipe_id, week_start_date and optional servings (1–100) are required' });
    }

    // Get recipe details
    const recipeResult = await client.query(
      'SELECT servings FROM recipes WHERE id = $1 AND household_id = $2',
      [recipe_id, householdId]
    );

    if (recipeResult.rows.length === 0) {
      return res.status(404).json({ error: 'Recipe not found' });
    }

    const recipe = recipeResult.rows[0];
    const scaleFactor = servingsWanted ? servingsWanted / Math.max(1, Number(recipe.servings) || 1) : 1;

    // Get recipe ingredients
    const ingredientsResult = await client.query(`
      SELECT ri.*, i.name
      FROM recipe_ingredients ri
      JOIN ingredients i ON ri.ingredient_id = i.id
      WHERE ri.recipe_id = $1
    `, [recipe_id]);

    const addedItems = [];

    for (const ing of ingredientsResult.rows) {
      if (onlyNames && !onlyNames.has(String(ing.name).toLowerCase())) continue;
      const scaledQuantity = (ing.quantity || 0) * scaleFactor;

      // Get price from grocery_prices
      const priceResult = await client.query(`
        SELECT price FROM grocery_prices
        WHERE ingredient_id = $1 AND store_name = 'Smiths' AND household_id = $2
        ORDER BY last_updated DESC
        LIMIT 1
      `, [ing.ingredient_id, householdId]);

      const estimatedPrice = priceResult.rows[0]?.price || 0;

      // Check if item already exists in grocery list for this week
      const existingItem = await client.query(`
        SELECT id, quantity FROM grocery_list
        WHERE ingredient_id = $1 AND week_start_date = $2 AND household_id = $3
      `, [ing.ingredient_id, week_start_date, householdId]);

      if (existingItem.rows.length > 0) {
        // Update existing item quantity
        const newQuantity = (existingItem.rows[0].quantity || 0) + scaledQuantity;
        await client.query(`
          UPDATE grocery_list
          SET quantity = $1
          WHERE id = $2
        `, [newQuantity, existingItem.rows[0].id]);

        addedItems.push(existingItem.rows[0].id);
      } else {
        // Insert new item
        const groceryItemResult = await client.query(`
          INSERT INTO grocery_list (household_id, ingredient_id, quantity, unit, estimated_price, week_start_date, is_purchased)
          VALUES ($1, $2, $3, $4, $5, $6, false)
          RETURNING id
        `, [householdId, ing.ingredient_id, scaledQuantity, ing.unit, estimatedPrice, week_start_date]);

        addedItems.push(groceryItemResult.rows[0].id);
      }
    }

    await client.query('COMMIT');

    // Fetch all added/updated items
    if (addedItems.length > 0) {
      const result = await pool.query(`
        SELECT gl.*, i.name as ingredient_name, i.category, gp.price as store_price
        FROM grocery_list gl
        JOIN ingredients i ON gl.ingredient_id = i.id
        LEFT JOIN grocery_prices gp ON i.id = gp.ingredient_id AND gp.store_name = 'Smiths' AND gp.household_id = gl.household_id
        WHERE gl.id = ANY($1)
        ORDER BY i.category, i.name
      `, [addedItems]);

      res.status(201).json(result.rows.map(withDisplayName));
    } else {
      res.status(201).json([]);
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error adding recipe to grocery list:', error);
    res.status(500).json({ error: 'Failed to add recipe to grocery list' });
  } finally {
    await releaseClient(client);
  }
});

// Mark item as purchased
router.patch('/:id/purchase', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
    const { is_purchased } = req.body;
    if (typeof is_purchased !== 'boolean') return res.status(400).json({ error: 'is_purchased must be true or false' });

    const result = await pool.query(`
      UPDATE grocery_list
      SET is_purchased = $1
      WHERE id = $2 AND household_id = $3
      RETURNING *
    `, [is_purchased, id, req.householdId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Grocery item not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating grocery item:', error);
    res.status(500).json({ error: 'Failed to update grocery item' });
  }
});

// Update grocery item
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
    const { quantity, unit, estimated_price } = req.body;

    // Only overwrite the fields that were sent.
    const result = await pool.query(`
      UPDATE grocery_list
      SET quantity = COALESCE($1, quantity), unit = COALESCE($2, unit), estimated_price = COALESCE($3, estimated_price)
      WHERE id = $4 AND household_id = $5
      RETURNING *
    `, [quantity ?? null, unit ?? null, estimated_price ?? null, id, req.householdId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Grocery item not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating grocery item:', error);
    res.status(500).json({ error: 'Failed to update grocery item' });
  }
});

// Clear entire grocery list for a week (must be before /:id route)
router.delete('/clear', async (req: Request, res: Response) => {
  try {
    const { week_start_date } = req.query;

    if (!isDate(week_start_date)) {
      return res.status(400).json({ error: 'week_start_date (YYYY-MM-DD) is required' });
    }

    await pool.query('DELETE FROM grocery_list WHERE week_start_date = $1 AND household_id = $2', [week_start_date, req.householdId]);
    res.json({ message: 'Grocery list cleared successfully' });
  } catch (error) {
    console.error('Error clearing grocery list:', error);
    res.status(500).json({ error: 'Failed to clear grocery list' });
  }
});

// Delete grocery item
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
    await pool.query('DELETE FROM grocery_list WHERE id = $1 AND household_id = $2', [id, req.householdId]);
    res.json({ message: 'Grocery item deleted successfully' });
  } catch (error) {
    console.error('Error deleting grocery item:', error);
    res.status(500).json({ error: 'Failed to delete grocery item' });
  }
});

// Add purchased items to pantry
router.post('/add-to-pantry', async (req: Request, res: Response) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const householdId = req.householdId;

    const { week_start_date } = req.body;

    if (!isDate(week_start_date)) {
      return res.status(400).json({ error: 'week_start_date (YYYY-MM-DD) is required' });
    }

    // Get all purchased items from grocery list
    const purchasedItems = await client.query(`
      SELECT gl.*, i.name as ingredient_name, i.category
      FROM grocery_list gl
      JOIN ingredients i ON gl.ingredient_id = i.id
      WHERE gl.week_start_date = $1 AND gl.is_purchased = true AND gl.household_id = $2
    `, [week_start_date, householdId]);

    // The pantry keeps what was bought under its tidy name ("Garlic", not
    // "garlic cloves, minced"), and restocks a lot that is already the same
    // thing, so recipe lines for one item land on one pantry row. Fresh
    // categories go to the fridge, the rest to the shelf; frozen lots are
    // never topped up with fresh groceries.
    type Lot = PantryRow & { id: number; storage_location: string };
    const pantryRows: Lot[] = (await client.query(
      `SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple,
              p.storage_location, p.expiration_date, p.is_frozen
       FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id WHERE p.household_id = $1`,
      [householdId]
    )).rows;
    let findLots = pantryMultiMatcher(pantryRows);

    let addedCount = 0;

    for (const item of purchasedItems.rows) {
      const name = displayName(item.ingredient_name);
      const location = inferStorageLocation(item.category);
      // Shelf life runs from today — the items are being bought now
      const expirationDate = await getExpirationDate(name, item.category);
      const fresh = findLots(item.ingredient_id, item.ingredient_name).filter((lot) => !lot.is_frozen);
      // Prefer the lot in the expected place; otherwise wherever this
      // household already keeps it.
      const existing = fresh.find((lot) => lot.storage_location === location) ?? fresh[0];

      // Restocking adds to the quantity when the units can be compared (or the
      // old stock had run out), and pushes the expiration out to the fresher
      // of the two, so old stock doesn't keep the item flagged.
      const oldQty = existing ? Number(existing.quantity) || 0 : 0;
      const boughtQty = Number(item.quantity) || 0;
      const added = existing && oldQty > 0
        ? convertQuantityForNames(boughtQty, item.unit || 'unit', existing.unit || 'unit', [name, existing.name])
        : null;

      if (existing && (oldQty <= 0 || added !== null)) {
        const [quantity, unit] = oldQty <= 0
          ? [item.quantity, item.unit]
          : [Math.round((oldQty + added!) * 100) / 100, existing.unit];
        await client.query(`
          UPDATE pantry
          SET quantity = $1, unit = $2,
              expiration_date = GREATEST(expiration_date, $3::date),
              last_updated = CURRENT_TIMESTAMP
          WHERE id = $4
        `, [quantity, unit, expirationDate, existing.id]);
        existing.quantity = quantity;
        existing.unit = unit;
        await recordEvent(client, {
          householdId: householdId!, userId: req.userId, kind: 'stocked', ingredientId: existing.ingredient_id,
          itemName: existing.name, quantity: item.quantity, unit: item.unit, details: { from: 'grocery_list' },
        });
      } else {
        // A new lot: nothing on hand yet, or stock in a unit that can't be added up.
        // The tidy name's own ingredient, made if the household doesn't have it yet.
        let ingredientId = existing?.ingredient_id ?? item.ingredient_id;
        if (!existing && name.toLowerCase() !== String(item.ingredient_name).trim().toLowerCase()) {
          const found = await client.query(
            'SELECT id FROM ingredients WHERE LOWER(name) = LOWER($1) AND household_id = $2 ORDER BY id LIMIT 1',
            [name, householdId]
          );
          ingredientId = found.rows[0]?.id ?? (await client.query(
            `INSERT INTO ingredients (household_id, name, category) VALUES ($1, $2, $3)
             ON CONFLICT (household_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
            [householdId, name, item.category]
          )).rows[0].id;
        }
        const inserted = await client.query(
          `INSERT INTO pantry (household_id, ingredient_id, quantity, unit, expiration_date, is_staple, storage_location)
           VALUES ($1, $2, $3, $4, $5, false, $6)
           RETURNING id`,
          [householdId, ingredientId, item.quantity, item.unit, expirationDate, location]
        );
        pantryRows.push({
          id: inserted.rows[0].id, ingredient_id: ingredientId, name: existing?.name ?? name,
          quantity: item.quantity, unit: item.unit, is_staple: false,
          storage_location: location, expiration_date: expirationDate, is_frozen: false,
        });
        findLots = pantryMultiMatcher(pantryRows);
        await recordEvent(client, {
          householdId: householdId!, userId: req.userId, kind: 'stocked', ingredientId,
          itemName: existing?.name ?? name, quantity: item.quantity, unit: item.unit, details: { from: 'grocery_list' },
        });
      }

      addedCount++;
    }

    await client.query('COMMIT');

    // After successfully adding items to pantry, refresh recommendations cache
    if (addedCount > 0) {
      console.log('🔄 Refreshing recommendations cache after pantry update...');

      try {
        // Get updated pantry items
        const pantryResult = await pool.query(`
          SELECT i.name
          FROM pantry p
          JOIN ingredients i ON p.ingredient_id = i.id
          WHERE p.household_id = $1 AND (p.quantity > 0 OR p.is_staple = true)
          ORDER BY i.name ASC
        `, [householdId]);

        // One name per ingredient, however many lots it has.
        const ingredientNames: string[] = Array.from(new Set(pantryResult.rows.map(row => row.name)));
        const pantrySignature = createPantrySignature(ingredientNames);

        // Fetch and cache new recipe recommendations
        const recommendations = await findRecipesByIngredients(ingredientNames, 2);

        await pool.query(`
          INSERT INTO cached_recipe_recommendations (household_id, pantry_signature, recommendations, expires_at)
          VALUES ($1, $2, $3, $4)
        `, [householdId, pantrySignature, JSON.stringify(recommendations), cacheExpiry()]);

        console.log(`✅ Cached ${recommendations.length} new recipe recommendations`);

        // Fetch and cache new ingredient combos
        const combos = await findIngredientCombos(ingredientNames, 5);

        await pool.query(`
          INSERT INTO cached_ingredient_combos (household_id, pantry_signature, combos, expires_at)
          VALUES ($1, $2, $3, $4)
        `, [householdId, pantrySignature, JSON.stringify(combos), cacheExpiry()]);

        console.log(`✅ Cached ${combos.length} new ingredient combos`);
      } catch (cacheError) {
        // Log error but don't fail the request
        console.error('⚠️  Error refreshing recommendations cache:', cacheError);
      }
    }

    res.json({
      message: `Added ${addedCount} purchased items to pantry`,
      count: addedCount
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error adding purchased items to pantry:', error);
    res.status(500).json({ error: 'Failed to add items to pantry' });
  } finally {
    await releaseClient(client);
  }
});

// Get/update grocery prices
router.get('/prices', async (req: Request, res: Response) => {
  try {
    const { store_name } = req.query;

    let query = 'SELECT gp.*, i.name as ingredient_name FROM grocery_prices gp JOIN ingredients i ON gp.ingredient_id = i.id WHERE gp.household_id = $1';
    const params: any[] = [req.householdId];

    if (store_name) {
      params.push(store_name);
      query += ` AND gp.store_name = $${params.length}`;
    }

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching grocery prices:', error);
    res.status(500).json({ error: 'Failed to fetch grocery prices' });
  }
});

router.post('/prices', async (req: Request, res: Response) => {
  try {
    const { ingredient_id, store_name, price, quantity, unit } = req.body;
    if (!(await belongsToHousehold(pool, 'ingredients', ingredient_id, req.householdId))) {
      return res.status(404).json({ error: 'Ingredient not found' });
    }

    const result = await pool.query(`
      INSERT INTO grocery_prices (household_id, ingredient_id, store_name, price, quantity, unit, last_updated)
      VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
      ON CONFLICT (household_id, ingredient_id, store_name)
      DO UPDATE SET
        price = EXCLUDED.price,
        quantity = EXCLUDED.quantity,
        unit = EXCLUDED.unit,
        last_updated = CURRENT_TIMESTAMP
      RETURNING *
    `, [req.householdId, ingredient_id, store_name, price, quantity, unit]);

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error adding grocery price:', error);
    res.status(500).json({ error: 'Failed to add grocery price' });
  }
});

export default router;
