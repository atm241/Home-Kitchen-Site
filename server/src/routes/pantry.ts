import express, { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import pool, { releaseClient } from '../config/database';
import { belongsToHousehold } from '../utils/ownership';
import { categorizeIngredient } from '../services/ingredientCategorizer';
import { lookupBarcode } from '../services/barcodeService';
import { getExpirationDate } from '../services/shelfLife';
import { reserveAiCall } from '../services/aiQuota';
import { ImportError } from '../services/importError';
import { visionText } from '../services/aiProvider';
import { PriceObservation, recordPriceObservations } from '../services/priceLedger';
import { pantryKey } from '../services/pantryMatch';
import { convertQuantity } from '../services/unitConversion';
import {
  inferStorageLocation, isLeftoverLocation, isStorageLocation, leftoverShelfDays, StorageLocation,
} from '../services/storageLocation';
import { daysBetween, intInRange, isDate, isOptionalDate, thawLeadDays } from '../utils/validate';
import { thawReminders } from '../services/thawReminders';
import { emitHouseholdSync, syncOnSuccess } from '../services/householdEvents';
import { recordEvent } from '../services/kitchenEvents';

const router = express.Router();

// Keep the household's other screens current. Reading a receipt photo changes
// nothing; saving it (reconcile-receipt) does, and may also tick items off
// the grocery list (emitted in the handler).
router.use(syncOnSuccess((req) => {
  if (req.path === '/parse-receipt') return null;
  if (req.path.startsWith('/leftovers') || req.path === '/add-servings' || req.path === '/consume-servings') {
    return 'leftovers';
  }
  return 'pantry';
}));
const MAX_QUANTITY = 99999;

const MAX_REMINDER_RANGE_DAYS = 120;
const MAX_LOT_NOTE = 120;
const MAX_SERVINGS = 1000;
const MAX_NOTES = 2000;
const MAX_RECEIPT_ITEMS = 200;
const MAX_PRICE = 100000;

/**
 * Optional pantry fields shared by add and update. Missing fields come back
 * as null so the SQL can keep what the row already has.
 */
function parsePantryFields(body: Record<string, unknown>) {
  const errors: string[] = [];
  const quantity = body.quantity === undefined || body.quantity === null || body.quantity === ''
    ? null
    : Number(body.quantity);
  if (quantity !== null && (!Number.isFinite(quantity) || quantity < 0 || quantity > MAX_QUANTITY)) {
    errors.push(`quantity must be between 0 and ${MAX_QUANTITY}`);
  }
  const unit = typeof body.unit === 'string' ? body.unit.trim().slice(0, 50) || null : null;
  if (!isOptionalDate(body.expiration_date)) errors.push('expiration_date must be YYYY-MM-DD');
  if (body.is_frozen !== undefined && typeof body.is_frozen !== 'boolean') errors.push('is_frozen must be true or false');
  if (!isOptionalDate(body.frozen_on)) errors.push('frozen_on must be YYYY-MM-DD');
  const leadDays = body.thaw_lead_days === undefined ? null : thawLeadDays(body.thaw_lead_days);
  if (body.thaw_lead_days !== undefined && leadDays === null) errors.push('thaw_lead_days must be 0–7');

  const locationGiven = body.storage_location !== undefined && body.storage_location !== null;
  if (locationGiven && !isStorageLocation(body.storage_location)) {
    errors.push("storage_location must be 'fridge', 'freezer' or 'pantry'");
  }
  const lotNoteGiven = body.lot_note !== undefined;
  if (lotNoteGiven && body.lot_note !== null && typeof body.lot_note !== 'string') errors.push('lot_note must be text');
  if (typeof body.lot_note === 'string' && body.lot_note.trim().length > MAX_LOT_NOTE) {
    errors.push(`lot_note must be at most ${MAX_LOT_NOTE} characters`);
  }
  if (body.create_new_lot !== undefined && typeof body.create_new_lot !== 'boolean') {
    errors.push('create_new_lot must be true or false');
  }

  // storage_location and is_frozen describe the same thing; the location
  // wins when both are sent. Either may come back null ("not said").
  let storageLocation: StorageLocation | null = locationGiven && isStorageLocation(body.storage_location)
    ? body.storage_location
    : null;
  let isFrozen = typeof body.is_frozen === 'boolean' ? body.is_frozen : null;
  if (storageLocation) isFrozen = storageLocation === 'freezer';
  else if (isFrozen === true) storageLocation = 'freezer';

  return {
    errors,
    quantity,
    unit,
    expirationDate: (body.expiration_date as string) || null,
    isStaple: body.is_staple === true,
    isStapleGiven: typeof body.is_staple === 'boolean',
    isFrozen,
    frozenOn: (body.frozen_on as string) || null,
    leadDays,
    storageLocation,
    lotNote: typeof body.lot_note === 'string' ? body.lot_note.trim() || null : null,
    lotNoteGiven,
    createNewLot: body.create_new_lot === true,
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A positive serving count up to MAX_SERVINGS, or null. */
function servingsValue(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= MAX_SERVINGS ? n : null;
}

/** Optional free-text field: undefined (not sent), null (clear) or trimmed text. */
function optionalText(value: unknown, max: number): { ok: boolean; value: string | null | undefined } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string' || value.length > max) return { ok: false, value: undefined };
  return { ok: true, value: value.trim() || null };
}

// Frozen pantry items used by meals in the date range, each with the day to
// move it to the fridge. "Enough" is tracked across the whole range, so two
// meals drawing on the same 3 frozen chicken breasts can't both claim them.
router.get('/thaw-reminders', async (req: Request, res: Response) => {
  const start = req.query.start_date;
  const end = req.query.end_date;
  if (!isDate(start) || !isDate(end) || end < start || daysBetween(start, end) > MAX_REMINDER_RANGE_DAYS) {
    return res.status(400).json({ error: `Valid start_date and end_date (at most ${MAX_REMINDER_RANGE_DAYS} days apart) are required` });
  }
  try {
    res.json(await thawReminders(pool, req.householdId!, start, end));
  } catch (error) {
    console.error('Error loading thaw reminders:', error);
    res.status(500).json({ error: 'Failed to load thaw reminders' });
  }
});

// ---------------------------------------------------------------------------
// Leftovers: cooked food in the fridge or freezer, counted in servings.
// Mounted before the /:id routes.
// ---------------------------------------------------------------------------

router.get('/leftovers', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT l.*, r.image_url
       FROM leftovers l
       LEFT JOIN recipes r ON r.id = l.recipe_id AND r.household_id = l.household_id
       WHERE l.household_id = $1
       ORDER BY l.expiration_date ASC NULLS LAST, l.cooked_on DESC, l.id DESC`,
      [req.householdId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching leftovers:', error);
    res.status(500).json({ error: 'Failed to fetch leftovers' });
  }
});

router.post('/leftovers', async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const servings = servingsValue(body.servings_remaining);
  const location = body.storage_location ?? 'fridge';
  const notes = optionalText(body.notes, MAX_NOTES);
  const errors: string[] = [];
  if (!name || name.length > 255) errors.push('name is required (at most 255 characters)');
  if (servings === null) errors.push(`servings_remaining must be more than 0 and at most ${MAX_SERVINGS}`);
  if (!isLeftoverLocation(location)) errors.push("storage_location must be 'fridge' or 'freezer'");
  if (!isOptionalDate(body.expiration_date)) errors.push('expiration_date must be YYYY-MM-DD');
  if (!notes.ok) errors.push(`notes must be text (at most ${MAX_NOTES} characters)`);
  const recipeGiven = body.recipe_id !== undefined && body.recipe_id !== null;
  if (recipeGiven && intInRange(body.recipe_id, 1, 2147483647) === null) errors.push('recipe_id must be a recipe id');
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });
  try {
    if (recipeGiven && !(await belongsToHousehold(pool, 'recipes', body.recipe_id, req.householdId))) {
      return res.status(404).json({ error: 'Recipe not found' });
    }
    const result = await pool.query(
      `INSERT INTO leftovers (household_id, recipe_id, name, servings_remaining, storage_location, expiration_date, notes)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE + $7::int), $8)
       RETURNING *`,
      [req.householdId, recipeGiven ? Number(body.recipe_id) : null, name, servings, location,
        body.expiration_date || null, leftoverShelfDays(location), notes.value ?? null]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error adding leftovers:', error);
    res.status(500).json({ error: 'Failed to add leftovers' });
  }
});

// Fields left out keep their values. Eating the last serving (0 or less
// remaining) deletes the row. Moving leftovers between fridge and freezer
// without a new expiration_date restarts the clock for the new place.
router.patch('/leftovers/:id', async (req: Request, res: Response) => {
  const id = intInRange(req.params.id, 1, 2147483647);
  if (id === null) return res.status(400).json({ error: 'Invalid ID' });
  const body = req.body ?? {};
  const errors: string[] = [];
  let servings: number | null = null;
  if (body.servings_remaining !== undefined) {
    servings = typeof body.servings_remaining === 'boolean' || body.servings_remaining === null || body.servings_remaining === ''
      ? NaN
      : Number(body.servings_remaining);
    if (!Number.isFinite(servings) || servings > MAX_SERVINGS) errors.push(`servings_remaining must be a number up to ${MAX_SERVINGS}`);
  }
  if (body.storage_location !== undefined && !isLeftoverLocation(body.storage_location)) {
    errors.push("storage_location must be 'fridge' or 'freezer'");
  }
  if (!isOptionalDate(body.expiration_date)) errors.push('expiration_date must be YYYY-MM-DD');
  const notes = optionalText(body.notes, MAX_NOTES);
  if (!notes.ok) errors.push(`notes must be text (at most ${MAX_NOTES} characters)`);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  try {
    if (servings !== null && servings <= 0) {
      const deleted = await pool.query(
        'DELETE FROM leftovers WHERE id = $1 AND household_id = $2 RETURNING id',
        [id, req.householdId]
      );
      if (!deleted.rowCount) return res.status(404).json({ error: 'Leftovers not found' });
      return res.json({ deleted: true, id });
    }
    const location = body.storage_location ?? null;
    const result = await pool.query(
      `UPDATE leftovers
       SET servings_remaining = COALESCE($1::numeric, servings_remaining),
           storage_location = COALESCE($2::varchar, storage_location),
           expiration_date = CASE
             WHEN $3 THEN $4::date
             WHEN $2::varchar IS NOT NULL AND $2::varchar <> storage_location THEN CURRENT_DATE + $5::int
             ELSE expiration_date END,
           notes = CASE WHEN $6 THEN $7 ELSE notes END
       WHERE id = $8 AND household_id = $9
       RETURNING *`,
      [servings, location, body.expiration_date !== undefined, body.expiration_date || null,
        isLeftoverLocation(location) ? leftoverShelfDays(location) : 0,
        notes.value !== undefined, notes.value ?? null, id, req.householdId]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Leftovers not found' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating leftovers:', error);
    res.status(500).json({ error: 'Failed to update leftovers' });
  }
});

router.delete('/leftovers/:id', async (req: Request, res: Response) => {
  const id = intInRange(req.params.id, 1, 2147483647);
  if (id === null) return res.status(400).json({ error: 'Invalid ID' });
  try {
    const result = await pool.query(
      'DELETE FROM leftovers WHERE id = $1 AND household_id = $2 RETURNING id',
      [id, req.householdId]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Leftovers not found' });
    res.json({ deleted: true, id });
  } catch (error) {
    console.error('Error deleting leftovers:', error);
    res.status(500).json({ error: 'Failed to delete leftovers' });
  }
});

// Get all pantry items
router.get('/', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(`
      SELECT p.*, i.name as ingredient_name, i.category
      FROM pantry p
      JOIN ingredients i ON p.ingredient_id = i.id
      WHERE p.household_id = $1
      ORDER BY i.name ASC,
               CASE p.storage_location WHEN 'fridge' THEN 0 WHEN 'pantry' THEN 1 ELSE 2 END,
               p.expiration_date ASC NULLS LAST, p.id
    `, [req.householdId]);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching pantry items:', error);
    res.status(500).json({ error: 'Failed to fetch pantry items' });
  }
});

// Get pantry staples
router.get('/staples', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(`
      SELECT p.*, i.name as ingredient_name, i.category
      FROM pantry p
      JOIN ingredients i ON p.ingredient_id = i.id
      WHERE p.is_staple = true AND p.household_id = $1
      ORDER BY i.name ASC
    `, [req.householdId]);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching pantry staples:', error);
    res.status(500).json({ error: 'Failed to fetch pantry staples' });
  }
});

// Look up a scanned barcode via Open Food Facts (must be before /:id-style routes)
router.get('/barcode/:code', async (req: Request, res: Response) => {
  try {
    const { code } = req.params;
    const product = await lookupBarcode(code);
    if (!product) return res.status(404).json({ error: 'Product not found for this barcode' });
    res.json(product);
  } catch (error) {
    console.error('Error looking up barcode:', error);
    res.status(500).json({ error: 'Failed to look up barcode' });
  }
});

type PantryFields = ReturnType<typeof parsePantryFields>;

/**
 * Add a lot, or top up the one it belongs with. A lot of the same ingredient
 * in the same place with the same expiry (or both undated) is the same lot,
 * unless create_new_lot is set. Stock in a unit that can't be added to the
 * existing lot's ("1 bag" onto "2 cups") becomes its own lot too.
 */
async function addOrMergeLot(
  client: PoolClient,
  householdId: number,
  ingredient: { id: number; name: string; category: string | null },
  fields: PantryFields,
  userId?: number
): Promise<{ row: Record<string, unknown>; merged: boolean }> {
  // Every add is a purchase or a find, for the food log. It commits or rolls
  // back with the lot.
  if (fields.quantity !== null && fields.quantity > 0) {
    await recordEvent(client, {
      householdId, userId, kind: 'stocked', ingredientId: ingredient.id, itemName: ingredient.name,
      quantity: fields.quantity, unit: fields.unit,
    });
  }

  const location: StorageLocation = fields.storageLocation ?? inferStorageLocation(ingredient.category);
  const isFrozen = location === 'freezer';

  if (!fields.createNewLot) {
    const existing = (await client.query(
      `SELECT id, quantity, unit FROM pantry
       WHERE household_id = $1 AND ingredient_id = $2 AND storage_location = $3
         AND expiration_date IS NOT DISTINCT FROM $4::date
       ORDER BY id LIMIT 1
       FOR UPDATE`,
      [householdId, ingredient.id, location, fields.expirationDate]
    )).rows[0];

    if (existing) {
      const oldQty = existing.quantity === null ? null : Number(existing.quantity);
      let quantity: number | null = oldQty;
      let unit: string | null = existing.unit;
      let mergeable = true;
      if (fields.quantity !== null) {
        if (!oldQty) {
          // Nothing (or an unknown amount) left: the new stock replaces it.
          [quantity, unit] = [fields.quantity, fields.unit ?? existing.unit];
        } else {
          const added = convertQuantity(fields.quantity, fields.unit ?? existing.unit, existing.unit, ingredient.name);
          if (added === null) mergeable = false;
          else quantity = round2(oldQty + added);
        }
      }
      if (mergeable) {
        const result = await client.query(
          `UPDATE pantry
           SET quantity = $1, unit = $2,
               is_staple = COALESCE($3::boolean, is_staple),
               is_frozen = $4,
               frozen_on = CASE WHEN $4 THEN COALESCE($5::date, frozen_on, CURRENT_DATE) END,
               thaw_lead_days = COALESCE($6::smallint, thaw_lead_days),
               lot_note = CASE WHEN $7 THEN $8 ELSE lot_note END,
               last_updated = CURRENT_TIMESTAMP
           WHERE id = $9
           RETURNING *`,
          [quantity, unit, fields.isStapleGiven ? fields.isStaple : null, isFrozen, fields.frozenOn,
            fields.leadDays, fields.lotNoteGiven, fields.lotNote, existing.id]
        );
        return { row: result.rows[0], merged: true };
      }
    }
  }

  const result = await client.query(
    `INSERT INTO pantry (household_id, ingredient_id, quantity, unit, expiration_date, is_staple,
                         is_frozen, frozen_on, thaw_lead_days, storage_location, lot_note, last_updated)
     VALUES ($1, $2, $3, $4, $5, $6, $7,
             CASE WHEN $7 THEN COALESCE($8::date, CURRENT_DATE) END,
             COALESCE($9::smallint, 1), $10, $11, CURRENT_TIMESTAMP)
     RETURNING *`,
    [householdId, ingredient.id, fields.quantity, fields.unit, fields.expirationDate, fields.isStaple,
      isFrozen, fields.frozenOn, fields.leadDays, location, fields.lotNote]
  );
  return { row: result.rows[0], merged: false };
}

// Add a pantry lot. storage_location ('fridge' | 'freezer' | 'pantry') and
// is_frozen are kept in step; with neither, the place is inferred from the
// ingredient's category. Matching stock is merged (see addOrMergeLot).
router.post('/', async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const fields = parsePantryFields(body);
  if (fields.errors.length) return res.status(400).json({ error: fields.errors.join('; ') });
  const ingredientId = intInRange(body.ingredient_id, 1, 2147483647);
  if (ingredientId === null) return res.status(404).json({ error: 'Ingredient not found' });

  const client = await pool.connect();
  try {
    const ingredient = (await client.query(
      'SELECT id, name, category FROM ingredients WHERE id = $1 AND household_id = $2',
      [ingredientId, req.householdId]
    )).rows[0];
    if (!ingredient) return res.status(404).json({ error: 'Ingredient not found' });

    await client.query('BEGIN');
    const { row } = await addOrMergeLot(client, req.householdId!, ingredient, fields, req.userId);
    await client.query('COMMIT');
    res.status(201).json(row);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error adding pantry item:', error);
    res.status(500).json({ error: 'Failed to add pantry item' });
  } finally {
    await releaseClient(client);
  }
});

// Move a frozen item to the fridge: it stops being frozen and gets a fresh
// fridge expiry from the shelf-life table.
router.post('/:id/thaw', async (req: Request, res: Response) => {
  const id = intInRange(req.params.id, 1, 2147483647);
  if (id === null) return res.status(400).json({ error: 'Invalid ID' });
  try {
    const found = await pool.query(
      `SELECT i.name, i.category FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
       WHERE p.id = $1 AND p.household_id = $2`,
      [id, req.householdId]
    );
    if (found.rows.length === 0) return res.status(404).json({ error: 'Pantry item not found' });
    const expiration = await getExpirationDate(found.rows[0].name, found.rows[0].category);
    const result = await pool.query(
      `UPDATE pantry
       SET is_frozen = false, storage_location = 'fridge', frozen_on = NULL, expiration_date = $1,
           last_updated = CURRENT_TIMESTAMP
       WHERE id = $2 AND household_id = $3
       RETURNING *`,
      [expiration, id, req.householdId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Pantry item not found' });
    res.json({ ...result.rows[0], ingredient_name: found.rows[0].name, category: found.rows[0].category });
  } catch (error) {
    console.error('Error thawing pantry item:', error);
    res.status(500).json({ error: 'Failed to mark item thawed' });
  }
});

// Get expiring pantry items and recipes that can use them
// Suggested expiration date for a food, from the shelf-life reference table
router.get('/suggested-expiry', async (req: Request, res: Response) => {
  try {
    const name = (req.query.name as string) || '';
    const category = (req.query.category as string) || null;
    if (!name) return res.status(400).json({ error: 'name is required' });

    const expiration_date = await getExpirationDate(name, category);
    res.json({ expiration_date });
  } catch (error) {
    console.error('Error computing suggested expiry:', error);
    res.status(500).json({ error: 'Failed to compute suggested expiration' });
  }
});

router.get('/use-it-up', async (req: Request, res: Response) => {
  try {
    const days = req.query.days === undefined ? 5 : intInRange(req.query.days, 0, 365);
    if (days === null) return res.status(400).json({ error: 'days must be 0–365' });

    const expiringResult = await pool.query(`
      SELECT
        p.id, p.quantity, p.unit, p.expiration_date,
        i.name as ingredient_name, i.category,
        (p.expiration_date::date - CURRENT_DATE)::int as days_until_expiry
      FROM pantry p
      JOIN ingredients i ON p.ingredient_id = i.id
      WHERE p.household_id = $2
        AND NOT p.is_frozen
        AND p.expiration_date IS NOT NULL
        AND p.expiration_date::date <= CURRENT_DATE + ($1 * INTERVAL '1 day')
      ORDER BY p.expiration_date ASC
    `, [days, req.householdId]);

    // Recipe imports create their own ingredient rows, so pantry items and
    // recipe ingredients rarely share an id — match by name containment
    // instead ("Black Beans" ⊂ "(15-ounce) can black beans, rinsed").
    const recipesResult = await pool.query(`
      SELECT
        r.id, r.name, r.image_url, r.category, r.servings, r.calories,
        r.prep_time, r.cook_time, r.difficulty, r.dietary_tags, r.is_favorite,
        COUNT(DISTINCT p.id)::int as expiring_ingredient_count,
        json_agg(DISTINCT jsonb_build_object(
          'name', pi.name,
          'expiration_date', p.expiration_date,
          'days_until_expiry', (p.expiration_date::date - CURRENT_DATE)::int
        )) as expiring_ingredients
      FROM recipes r
      JOIN recipe_ingredients ri ON r.id = ri.recipe_id
      JOIN ingredients i ON ri.ingredient_id = i.id
      JOIN pantry p ON p.household_id = r.household_id
      JOIN ingredients pi ON p.ingredient_id = pi.id
      WHERE r.household_id = $2
        AND NOT p.is_frozen
        AND p.expiration_date IS NOT NULL
        AND p.expiration_date::date <= CURRENT_DATE + ($1 * INTERVAL '1 day')
        AND (LOWER(i.name) LIKE '%' || LOWER(pi.name) || '%'
          OR LOWER(pi.name) LIKE '%' || LOWER(i.name) || '%')
      GROUP BY r.id
      ORDER BY expiring_ingredient_count DESC, r.name ASC
      LIMIT 10
    `, [days, req.householdId]);

    res.json({
      expiringItems: expiringResult.rows,
      recipes: recipesResult.rows,
    });
  } catch (error) {
    console.error('Error fetching use-it-up data:', error);
    res.status(500).json({ error: 'Failed to fetch expiring item suggestions' });
  }
});

// Parse a receipt image and extract grocery items using AI vision
router.post('/parse-receipt', async (req: Request, res: Response) => {
  try {
    const { image, mediaType } = req.body;
    if (!image) return res.status(400).json({ error: 'Image data is required' });

    const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    const safeMediaType = (allowedTypes.includes(mediaType) ? mediaType : 'image/jpeg') as
      'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

    await reserveAiCall(req.householdId!, 'receipt');
    const reply = await visionText({
      tier: 'fast',
      maxTokens: 4096,
      imageBase64: image,
      mediaType: safeMediaType,
      prompt: `Analyze this grocery receipt. Extract the purchased grocery items, what each line cost, and the receipt's final total.
Return ONLY JSON with no other text:
{"store": "Smith's", "date": "2026-11-03", "total": 84.12, "items": [{"name": "milk", "quantity": 1, "unit": "gallon", "price": 3.49, "package_size": "1 gal"}, {"name": "eggs", "quantity": 12, "unit": "count", "price": 4.29, "package_size": "12 ct"}]}

Rules:
- total: the final amount paid (after tax and discounts) as a number, or null if you can't read it
- store: the store name, or null; date: the purchase date as YYYY-MM-DD, or null
- name: lowercase, human-readable (e.g. "chicken breast" not "BNLS SKNLS CHKN")
- quantity: a number, default 1 if unclear
- unit: best guess (lb, oz, count, bag, box, gallon, unit, etc.)
- price: what that line cost in total after any item discount, as a number, or null if you can't read it
- package_size: the size printed on the line ("16 oz", "5 lb bag"), or null
- Skip non-food items, tax lines, totals, and subtotals in items
- If this is not a receipt, return {"store": null, "date": null, "total": null, "items": []}`,
    });

    type RawItem = { name?: unknown; quantity?: unknown; unit?: unknown; price?: unknown; package_size?: unknown };
    let rawItems: RawItem[] = [];
    let total: number | null = null;
    let store: string | null = null;
    let purchasedOn: string | null = null;
    try {
      const jsonMatch = reply.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
      const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : [];
      if (Array.isArray(parsed)) {
        rawItems = parsed;
      } else if (parsed && typeof parsed === 'object') {
        rawItems = Array.isArray(parsed.items) ? parsed.items : [];
        total = typeof parsed.total === 'number' && parsed.total >= 0 ? round2(parsed.total) : null;
        store = typeof parsed.store === 'string' && parsed.store.trim() ? parsed.store.trim().slice(0, 100) : null;
        purchasedOn = isDate(parsed.date) ? parsed.date : null;
      }
    } catch {
      return res.status(500).json({ error: 'Failed to parse AI response' });
    }

    const results = [];
    for (const item of rawItems.slice(0, 100)) {
      if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
      const name = item.name.trim().slice(0, 255);
      const category = await categorizeIngredient(name);

      let ingResult = await pool.query(
        'SELECT id FROM ingredients WHERE LOWER(name) = LOWER($1) AND household_id = $2',
        [name, req.householdId]
      );
      let ingredientId: number;
      if (ingResult.rows.length > 0) {
        ingredientId = ingResult.rows[0].id;
      } else {
        const newIng = await pool.query(
          `INSERT INTO ingredients (household_id, name, category) VALUES ($1, $2, $3)
           ON CONFLICT (household_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
          [req.householdId, name, category]
        );
        ingredientId = newIng.rows[0].id;
      }

      const expiration_date = await getExpirationDate(name, category);
      const quantity = typeof item.quantity === 'number' && item.quantity > 0 && item.quantity <= MAX_QUANTITY
        ? item.quantity
        : 1;
      const price = typeof item.price === 'number' && Number.isFinite(item.price) && item.price >= 0 && item.price <= MAX_PRICE
        ? round2(item.price)
        : null;

      results.push({
        ingredient_id: ingredientId,
        name,
        quantity,
        unit: typeof item.unit === 'string' && item.unit.trim() ? item.unit.trim().slice(0, 50) : 'unit',
        category,
        expiration_date,
        price,
        package_size: typeof item.package_size === 'string' && item.package_size.trim()
          ? item.package_size.trim().slice(0, 100)
          : null,
      });
    }

    res.json({ items: results, total, store, purchased_on: purchasedOn });
  } catch (error) {
    if (error instanceof ImportError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Error parsing receipt:', error);
    res.status(500).json({ error: 'Failed to parse receipt' });
  }
});

/** A non-negative amount up to max, null when not given, NaN when invalid. */
function optionalAmount(value: unknown, max: number): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'boolean' ? NaN : Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : NaN;
}

interface ReceiptLine {
  ingredientId: number | null;
  name: string;
  category: string | null;
  fields: PantryFields;
  expirationGiven: boolean;
  price: number | null;
  packageSize: string | null;
  stock: boolean;
}

// Everything a scanned receipt means, in one step: the total counts against
// the budget, each line is stocked into the pantry (merged into a matching
// lot), priced lines go into the household's price ledger, and matching
// items on the week's grocery list get checked off. All or nothing.
router.post('/reconcile-receipt', async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const errors: string[] = [];

  const storeName = typeof body.store_name === 'string' ? body.store_name.trim().slice(0, 100) || null : null;
  if (body.store_name != null && typeof body.store_name !== 'string') errors.push('store_name must be text');
  if (!isOptionalDate(body.purchased_on)) errors.push('purchased_on must be YYYY-MM-DD');
  const purchasedOn: string | null = body.purchased_on || null;
  if (body.week_start_date != null && body.week_start_date !== '' && !isDate(body.week_start_date)) {
    errors.push('week_start_date must be YYYY-MM-DD');
  }
  const week: string | null = isDate(body.week_start_date) ? body.week_start_date : null;
  const total = optionalAmount(body.total, MAX_PRICE);
  if (Number.isNaN(total)) errors.push(`total must be between 0 and ${MAX_PRICE}`);

  const lines: ReceiptLine[] = [];
  if (!Array.isArray(body.items) || body.items.length > MAX_RECEIPT_ITEMS) {
    errors.push(`items must be a list of at most ${MAX_RECEIPT_ITEMS} entries`);
  } else {
    body.items.forEach((raw: unknown, i: number) => {
      const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const at = `items[${i}]`;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name || name.length > 255) errors.push(`${at}.name is required (at most 255 characters)`);
      const ingredientGiven = item.ingredient_id !== undefined && item.ingredient_id !== null;
      const ingredientId = ingredientGiven ? intInRange(item.ingredient_id, 1, 2147483647) : null;
      if (ingredientGiven && ingredientId === null) errors.push(`${at}.ingredient_id must be an ingredient id`);
      const fields = parsePantryFields({
        quantity: item.quantity,
        unit: item.unit,
        expiration_date: item.expiration_date,
        storage_location: item.storage_location,
      });
      errors.push(...fields.errors.map((e) => `${at}.${e}`));
      const price = optionalAmount(item.price, MAX_PRICE);
      if (Number.isNaN(price)) errors.push(`${at}.price must be between 0 and ${MAX_PRICE}`);
      if (item.stock_pantry !== undefined && typeof item.stock_pantry !== 'boolean') {
        errors.push(`${at}.stock_pantry must be true or false`);
      }
      lines.push({
        ingredientId,
        name,
        category: typeof item.category === 'string' && item.category.trim() ? item.category.trim().slice(0, 100) : null,
        fields,
        expirationGiven: item.expiration_date !== undefined,
        price,
        packageSize: typeof item.package_size === 'string' ? item.package_size.trim().slice(0, 100) || null : null,
        stock: item.stock_pantry !== false,
      });
    });
  }
  if (errors.length) return res.status(400).json({ error: errors.slice(0, 10).join('; ') });

  // Lookups that may call out (categorizing, shelf life) happen before the
  // transaction, so it isn't held open while they run.
  for (const line of lines) {
    if (!line.ingredientId) line.category ??= await categorizeIngredient(line.name);
    if (line.stock && !line.expirationGiven && line.fields.storageLocation !== 'freezer') {
      line.fields.expirationDate = await getExpirationDate(line.name, line.category);
    }
  }

  const householdId = req.householdId!;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let receiptId: number | null = null;
    if (total !== null) {
      receiptId = (await client.query(
        `INSERT INTO grocery_receipts (household_id, total, store_name, purchased_on)
         VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE)) RETURNING id`,
        [householdId, round2(total), storeName, purchasedOn]
      )).rows[0].id;
    }

    let stockedCount = 0;
    const bought = { ids: new Set<number>(), keys: new Set<string>() };
    const observations: PriceObservation[] = [];
    for (const line of lines) {
      // The id the client sent, if it's still this household's; else by name.
      let ingredient = line.ingredientId === null ? undefined : (await client.query(
        'SELECT id, name, category FROM ingredients WHERE id = $1 AND household_id = $2',
        [line.ingredientId, householdId]
      )).rows[0];
      ingredient ??= (await client.query(
        'SELECT id, name, category FROM ingredients WHERE LOWER(name) = LOWER($1) AND household_id = $2 ORDER BY id LIMIT 1',
        [line.name, householdId]
      )).rows[0];
      ingredient ??= (await client.query(
        `INSERT INTO ingredients (household_id, name, category) VALUES ($1, $2, $3)
         ON CONFLICT (household_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id, name, category`,
        [householdId, line.name, line.category ?? 'Other']
      )).rows[0];

      bought.ids.add(ingredient.id);
      bought.keys.add(pantryKey(line.name));
      bought.keys.add(pantryKey(ingredient.name));

      if (line.stock) {
        await addOrMergeLot(client, householdId, ingredient, line.fields, req.userId);
        stockedCount++;
      }
      if (line.price !== null) {
        observations.push({
          ingredient_id: ingredient.id,
          name: line.name,
          store_name: storeName || 'Receipt',
          price: line.price,
          quantity: line.fields.quantity,
          unit: line.fields.unit,
          package_size: line.packageSize,
          observed_on: purchasedOn,
          receipt_id: receiptId,
        });
      }
    }
    const pricedCount = await recordPriceObservations(client, householdId, observations);

    let checkedOffCount = 0;
    if (week) {
      const open = await client.query(
        `SELECT gl.id, gl.ingredient_id, i.name
         FROM grocery_list gl JOIN ingredients i ON i.id = gl.ingredient_id
         WHERE gl.household_id = $1 AND gl.week_start_date = $2 AND NOT COALESCE(gl.is_purchased, false)`,
        [householdId, week]
      );
      const ids = open.rows
        .filter((row) => bought.ids.has(row.ingredient_id) || bought.keys.has(pantryKey(row.name)))
        .map((row) => row.id);
      if (ids.length) {
        checkedOffCount = (await client.query(
          'UPDATE grocery_list SET is_purchased = true WHERE id = ANY($1::int[]) AND household_id = $2',
          [ids, householdId]
        )).rowCount ?? 0;
      }
    }

    await client.query('COMMIT');
    if (checkedOffCount > 0) emitHouseholdSync(householdId, 'grocery', req.userId);
    res.status(201).json({
      receipt_id: receiptId,
      stocked_count: stockedCount,
      priced_count: pricedCount,
      checked_off_count: checkedOffCount,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error reconciling receipt:', error);
    res.status(500).json({ error: 'Failed to save receipt' });
  } finally {
    await releaseClient(client);
  }
});

// Throw an item away, or part of it. The pantry loses it and the food log
// records it as waste. With no quantity (or at least what's on hand) the item
// is removed.
router.post('/:id/toss', async (req: Request, res: Response) => {
  const id = intInRange(req.params.id, 1, 2147483647);
  if (id === null) return res.status(400).json({ error: 'Invalid ID' });
  const raw = req.body?.quantity;
  const quantity = raw === undefined || raw === null || raw === '' ? null : Number(raw);
  if (quantity !== null && (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_QUANTITY)) {
    return res.status(400).json({ error: `quantity must be more than 0 and at most ${MAX_QUANTITY}` });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple, p.is_frozen,
              to_char(p.expiration_date, 'YYYY-MM-DD') AS expiration_date
       FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
       WHERE p.id = $1 AND p.household_id = $2
       FOR UPDATE OF p`,
      [id, req.householdId]
    );
    const item = found.rows[0];
    if (!item) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Pantry item not found' });
    }

    const have = item.quantity === null ? null : Number(item.quantity);
    const all = quantity === null || have === null || quantity >= have;
    const tossed = all ? have : round2(quantity!);
    if (all) {
      await client.query('DELETE FROM pantry WHERE id = $1', [id]);
    } else {
      await client.query(
        'UPDATE pantry SET quantity = $1, last_updated = CURRENT_TIMESTAMP WHERE id = $2',
        [round2(have! - quantity!), id]
      );
    }
    await recordEvent(client, {
      householdId: req.householdId!, userId: req.userId, kind: 'tossed',
      ingredientId: item.ingredient_id, itemName: item.name, quantity: tossed, unit: item.unit,
      // How close to its date it was: the start of knowing what goes to waste and why.
      details: { expiration_date: item.expiration_date, is_frozen: item.is_frozen, removed: all },
    });
    await client.query('COMMIT');
    res.json({ removed: all, tossed, unit: item.unit, remaining: all ? 0 : round2(have! - quantity!) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error tossing pantry item:', error);
    res.status(500).json({ error: 'Failed to record that' });
  } finally {
    await releaseClient(client);
  }
});

// The household's food log, newest first: what was stocked, used and tossed.
router.get('/events', async (req: Request, res: Response) => {
  const days = req.query.days === undefined ? 30 : intInRange(req.query.days, 1, 366);
  const kind = req.query.kind;
  if (days === null) return res.status(400).json({ error: 'days must be 1–366' });
  if (kind !== undefined && !['stocked', 'used', 'tossed'].includes(String(kind))) {
    return res.status(400).json({ error: 'kind must be stocked, used or tossed' });
  }
  try {
    const result = await pool.query(
      `SELECT e.id, e.kind, e.item_name, e.quantity, e.unit, e.recipe_id, e.cook_history_id,
              e.created_at, u.name AS user_name
       FROM kitchen_events e LEFT JOIN users u ON u.id = e.user_id
       WHERE e.household_id = $1
         AND e.created_at >= CURRENT_TIMESTAMP - make_interval(days => $2)
         AND ($3::text IS NULL OR e.kind = $3)
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT 500`,
      [req.householdId, days, kind ?? null]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching kitchen events:', error);
    res.status(500).json({ error: 'Failed to load the food log' });
  }
});

// Update pantry item. quantity/unit/expiration/staple are replaced; frozen
// fields, storage_location and lot_note left out of the body keep their
// current values. Unfreezing a freezer lot moves it to the fridge.
router.put('/:id', async (req: Request, res: Response) => {
  const id = intInRange(req.params.id, 1, 2147483647);
  if (id === null) return res.status(400).json({ error: 'Invalid ID' });
  const fields = parsePantryFields(req.body ?? {});
  if (fields.errors.length) return res.status(400).json({ error: fields.errors.join('; ') });
  try {
    const result = await pool.query(`
      UPDATE pantry
      SET quantity = $1, unit = $2, expiration_date = $3, is_staple = $4,
          is_frozen = COALESCE($5::boolean, is_frozen),
          frozen_on = CASE WHEN COALESCE($5::boolean, is_frozen)
                           THEN COALESCE($6::date, frozen_on, CURRENT_DATE) END,
          thaw_lead_days = COALESCE($7::smallint, thaw_lead_days),
          storage_location = COALESCE($10::varchar,
            CASE WHEN $5::boolean IS FALSE AND storage_location = 'freezer' THEN 'fridge' ELSE storage_location END),
          lot_note = CASE WHEN $11 THEN $12 ELSE lot_note END,
          last_updated = CURRENT_TIMESTAMP
      WHERE id = $8 AND household_id = $9
      RETURNING *
    `, [fields.quantity, fields.unit, fields.expirationDate, fields.isStaple,
        fields.isFrozen, fields.frozenOn, fields.leadDays, id, req.householdId,
        fields.storageLocation, fields.lotNoteGiven, fields.lotNote]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Pantry item not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating pantry item:', error);
    res.status(500).json({ error: 'Failed to update pantry item' });
  }
});

// Remove item from pantry
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
    await pool.query('DELETE FROM pantry WHERE id = $1 AND household_id = $2', [id, req.householdId]);
    res.json({ message: 'Pantry item removed successfully' });
  } catch (error) {
    console.error('Error removing pantry item:', error);
    res.status(500).json({ error: 'Failed to remove pantry item' });
  }
});

// Add servings to pantry (after making a meal)
router.post('/add-servings', async (req: Request, res: Response) => {
  const { scheduled_meal_id, servings_made, date_made } = req.body ?? {};
  const mealId = intInRange(scheduled_meal_id, 1, 2147483647);
  const made = intInRange(servings_made, 1, 1000);
  if (mealId === null || made === null || !isOptionalDate(date_made)) {
    return res.status(400).json({ error: 'scheduled_meal_id, servings_made (1–1000) and an optional date_made are required' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify the scheduled meal belongs to this household before recording against it
    const mealCheck = await client.query(
      'SELECT id FROM scheduled_meals WHERE id = $1 AND household_id = $2',
      [mealId, req.householdId]
    );
    if (mealCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Scheduled meal not found' });
    }

    await client.query(`
      INSERT INTO meal_portions (scheduled_meal_id, servings_made, servings_consumed, date_made)
      VALUES ($1, $2, 0, COALESCE($3::date, CURRENT_DATE))
    `, [mealId, made, date_made || null]);

    await client.query('COMMIT');
    res.json({ message: 'Meal servings recorded successfully' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error adding meal servings:', error);
    res.status(500).json({ error: 'Failed to add meal servings' });
  } finally {
    await releaseClient(client);
  }
});

// Consume servings from pantry (meal portions)
router.post('/consume-servings', async (req: Request, res: Response) => {
  const portionId = intInRange(req.body?.meal_portion_id, 1, 2147483647);
  const consumed = intInRange(req.body?.servings_consumed, 1, 1000);
  if (portionId === null || consumed === null) {
    return res.status(400).json({ error: 'meal_portion_id and servings_consumed (1–1000) are required' });
  }
  try {
    const result = await pool.query(`
      UPDATE meal_portions mp
      SET servings_consumed = LEAST(servings_consumed + $1, servings_made)
      FROM scheduled_meals sm
      WHERE mp.scheduled_meal_id = sm.id
        AND mp.id = $2 AND sm.household_id = $3
      RETURNING mp.*
    `, [consumed, portionId, req.householdId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Meal portion not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error consuming servings:', error);
    res.status(500).json({ error: 'Failed to consume servings' });
  }
});

export default router;
