import express, { Request, Response } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import pool, { releaseClient } from '../config/database';
import { belongsToHousehold } from '../utils/ownership';
import { categorizeIngredient } from '../services/ingredientCategorizer';
import { lookupBarcode } from '../services/barcodeService';
import { getExpirationDate } from '../services/shelfLife';
import { reserveAiCall } from '../services/aiQuota';
import { ImportError } from '../services/videoRecipeImporter';
import { pantryMatcher, PantryRow } from '../services/pantryMatch';
import { normalizeUnit } from '../services/planGrocery';
import { recordEvent, round2 } from '../services/kitchenEvents';
import { canonicalUnit } from '../services/units';
import { daysBetween, intInRange, isDate, isOptionalDate, shiftDate, thawLeadDays } from '../utils/validate';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const router = express.Router();
const MAX_QUANTITY = 99999;

/**
 * How much a manual add put into the pantry, for the food log: the whole
 * amount for a new item, the increase for a restock in the same unit, and
 * undefined when nothing was added (an edit downwards, or a unit change that
 * can't be compared).
 */
function stockedAmount(
  before: { quantity: string | null; unit: string | null } | undefined,
  quantity: number | null,
  unit: string | null
): number | null | undefined {
  if (!before) return quantity;
  if (quantity === null || before.quantity === null) return undefined;
  if (canonicalUnit(before.unit) !== canonicalUnit(unit)) return undefined;
  const increase = round2(quantity - Number(before.quantity));
  return increase > 0 ? increase : undefined;
}
const MAX_REMINDER_RANGE_DAYS = 120;

interface FrozenStock extends PantryRow {
  id: number;
  thaw_lead_days: number;
}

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
  return {
    errors,
    quantity,
    unit,
    expirationDate: (body.expiration_date as string) || null,
    isStaple: body.is_staple === true,
    isFrozen: typeof body.is_frozen === 'boolean' ? body.is_frozen : null,
    frozenOn: (body.frozen_on as string) || null,
    leadDays,
  };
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
    const [meals, stock] = await Promise.all([
      pool.query(
        `SELECT sm.id AS meal_id, sm.recipe_id, to_char(sm.meal_date, 'YYYY-MM-DD') AS meal_date,
                sm.meal_type, sm.servings AS meal_servings, r.servings AS recipe_servings,
                r.name AS recipe_name, ri.ingredient_id, i.name AS ingredient_name,
                ri.quantity AS recipe_quantity, ri.unit AS recipe_unit
         FROM scheduled_meals sm
         JOIN recipes r ON r.id = sm.recipe_id AND r.household_id = sm.household_id
         JOIN recipe_ingredients ri ON ri.recipe_id = r.id
         JOIN ingredients i ON i.id = ri.ingredient_id
         WHERE sm.household_id = $1 AND sm.meal_date BETWEEN $2 AND $3
         ORDER BY sm.meal_date, sm.id`,
        [req.householdId, start, end]
      ),
      pool.query(
        `SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple, p.thaw_lead_days
         FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
         WHERE p.household_id = $1 AND p.is_frozen
           AND (p.is_staple OR COALESCE(p.quantity, 1) > 0)`,
        [req.householdId]
      ),
    ]);
    const findFrozen = pantryMatcher<FrozenStock>(stock.rows);

    interface Reminder {
      meal_id: number;
      recipe_id: number;
      recipe_name: string;
      meal_date: string;
      meal_type: string | null;
      thaw_date: string;
      pantry_id: number;
      ingredient_name: string;
      quantity_to_thaw: number | null;
      unit: string | null;
      quantity_on_hand: number | null;
      unit_on_hand: string | null;
      enough_in_freezer: boolean | null;
      thaw_lead_days: number;
    }
    const reminders = new Map<string, Reminder>();

    // Meals arrive in date order, so Map insertion order is date order too.
    for (const meal of meals.rows) {
      const frozen = findFrozen(Number(meal.ingredient_id), meal.ingredient_name);
      if (!frozen) continue;
      const mealDate = String(meal.meal_date);
      const required = meal.recipe_quantity === null
        ? null
        : Number(meal.recipe_quantity) *
          (Math.max(1, Number(meal.meal_servings) || 1) / Math.max(1, Number(meal.recipe_servings) || 1));
      const key = `${meal.meal_id}:${frozen.id}:${normalizeUnit(meal.recipe_unit)}`;
      const existing = reminders.get(key);
      const total = required === null || existing?.quantity_to_thaw === null
        ? null
        : (existing?.quantity_to_thaw ?? 0) + required;
      reminders.set(key, {
        meal_id: Number(meal.meal_id),
        recipe_id: Number(meal.recipe_id),
        recipe_name: meal.recipe_name,
        meal_date: mealDate,
        meal_type: meal.meal_type,
        thaw_date: shiftDate(mealDate, -Number(frozen.thaw_lead_days)),
        pantry_id: frozen.id,
        ingredient_name: frozen.name,
        quantity_to_thaw: total,
        unit: meal.recipe_unit,
        quantity_on_hand: frozen.quantity === null ? null : Number(frozen.quantity),
        unit_on_hand: frozen.unit,
        enough_in_freezer: null,
        thaw_lead_days: Number(frozen.thaw_lead_days),
      });
    }

    // Draw each frozen item down meal by meal, in date order.
    const remaining = new Map<number, number>();
    for (const reminder of reminders.values()) {
      if (reminder.quantity_to_thaw !== null) {
        reminder.quantity_to_thaw = Math.round(reminder.quantity_to_thaw * 100) / 100;
      }
      const comparable = reminder.quantity_to_thaw !== null && reminder.quantity_on_hand !== null &&
        normalizeUnit(reminder.unit) === normalizeUnit(reminder.unit_on_hand);
      if (!comparable) continue;
      const left = (remaining.get(reminder.pantry_id) ?? reminder.quantity_on_hand!) - reminder.quantity_to_thaw!;
      remaining.set(reminder.pantry_id, left);
      reminder.enough_in_freezer = left >= -0.001;
    }

    res.json(Array.from(reminders.values()).sort((a, b) =>
      a.thaw_date.localeCompare(b.thaw_date) || a.meal_date.localeCompare(b.meal_date)
    ));
  } catch (error) {
    console.error('Error loading thaw reminders:', error);
    res.status(500).json({ error: 'Failed to load thaw reminders' });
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
      ORDER BY i.name ASC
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

// Add item to pantry (replaces the existing row for that ingredient).
// Frozen fields left out of the body keep their current values.
router.post('/', async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const fields = parsePantryFields(body);
  if (fields.errors.length) return res.status(400).json({ error: fields.errors.join('; ') });
  try {
    if (!(await belongsToHousehold(pool, 'ingredients', body.ingredient_id, req.householdId))) {
      return res.status(404).json({ error: 'Ingredient not found' });
    }

    const before = await pool.query(
      'SELECT quantity, unit FROM pantry WHERE household_id = $1 AND ingredient_id = $2',
      [req.householdId, body.ingredient_id]
    );
    const result = await pool.query(`
      INSERT INTO pantry (household_id, ingredient_id, quantity, unit, expiration_date, is_staple,
                          is_frozen, frozen_on, thaw_lead_days, last_updated)
      VALUES ($1, $2, $3, $4, $5, $6,
              COALESCE($7::boolean, false),
              CASE WHEN COALESCE($7::boolean, false) THEN COALESCE($8::date, CURRENT_DATE) END,
              COALESCE($9::smallint, 1),
              CURRENT_TIMESTAMP)
      ON CONFLICT (household_id, ingredient_id)
      DO UPDATE SET
        quantity = EXCLUDED.quantity,
        unit = EXCLUDED.unit,
        expiration_date = EXCLUDED.expiration_date,
        is_staple = EXCLUDED.is_staple,
        is_frozen = COALESCE($7::boolean, pantry.is_frozen),
        frozen_on = CASE WHEN COALESCE($7::boolean, pantry.is_frozen)
                         THEN COALESCE($8::date, pantry.frozen_on, CURRENT_DATE) END,
        thaw_lead_days = COALESCE($9::smallint, pantry.thaw_lead_days),
        last_updated = CURRENT_TIMESTAMP
      RETURNING *
    `, [req.householdId, body.ingredient_id, fields.quantity, fields.unit, fields.expirationDate, fields.isStaple,
        fields.isFrozen, fields.frozenOn, fields.leadDays]);

    const added = stockedAmount(before.rows[0], fields.quantity, fields.unit);
    if (added !== undefined) {
      const name = (await pool.query('SELECT name FROM ingredients WHERE id = $1', [body.ingredient_id])).rows[0]?.name;
      await recordEvent(pool, {
        householdId: req.householdId!, userId: req.userId, kind: 'stocked',
        ingredientId: body.ingredient_id, itemName: name ?? 'Unknown item', quantity: added, unit: fields.unit,
      }).catch(error => console.error('Error logging pantry event:', error));
    }

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error adding pantry item:', error);
    res.status(500).json({ error: 'Failed to add pantry item' });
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
       SET is_frozen = false, frozen_on = NULL, expiration_date = $1, last_updated = CURRENT_TIMESTAMP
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
    const message = await anthropic.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 2048,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: safeMediaType, data: image },
            },
            {
              type: 'text',
              text: `Analyze this grocery receipt. Extract the purchased grocery items and the receipt's final total.
Return ONLY JSON with no other text:
{"store": "Smith's", "date": "2026-11-03", "total": 84.12, "items": [{"name": "milk", "quantity": 1, "unit": "gallon"}, {"name": "eggs", "quantity": 12, "unit": "count"}]}

Rules:
- total: the final amount paid (after tax and discounts) as a number, or null if you can't read it
- store: the store name, or null; date: the purchase date as YYYY-MM-DD, or null
- name: lowercase, human-readable (e.g. "chicken breast" not "BNLS SKNLS CHKN")
- quantity: a number, default 1 if unclear
- unit: best guess (lb, oz, count, bag, box, gallon, unit, etc.)
- Skip non-food items, tax lines, totals, and subtotals in items
- If this is not a receipt, return {"store": null, "date": null, "total": null, "items": []}`,
            },
          ],
        },
      ],
    });

    const content = message.content[0];
    if (content.type !== 'text') {
      return res.status(500).json({ error: 'Unexpected AI response' });
    }

    let rawItems: { name: string; quantity: number; unit: string }[] = [];
    let total: number | null = null;
    let store: string | null = null;
    let purchasedOn: string | null = null;
    try {
      const jsonMatch = content.text.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
      const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : [];
      if (Array.isArray(parsed)) {
        rawItems = parsed;
      } else if (parsed && typeof parsed === 'object') {
        rawItems = Array.isArray(parsed.items) ? parsed.items : [];
        total = typeof parsed.total === 'number' && parsed.total >= 0 ? Math.round(parsed.total * 100) / 100 : null;
        store = typeof parsed.store === 'string' && parsed.store.trim() ? parsed.store.trim().slice(0, 100) : null;
        purchasedOn = isDate(parsed.date) ? parsed.date : null;
      }
    } catch {
      return res.status(500).json({ error: 'Failed to parse AI response' });
    }

    const results = [];
    for (const item of rawItems.slice(0, 100)) {
      if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
      item.name = item.name.trim().slice(0, 255);
      const category = await categorizeIngredient(item.name);

      let ingResult = await pool.query(
        'SELECT id FROM ingredients WHERE LOWER(name) = LOWER($1) AND household_id = $2',
        [item.name, req.householdId]
      );
      let ingredientId: number;
      if (ingResult.rows.length > 0) {
        ingredientId = ingResult.rows[0].id;
      } else {
        const newIng = await pool.query(
          'INSERT INTO ingredients (household_id, name, category) VALUES ($1, $2, $3) RETURNING id',
          [req.householdId, item.name, category]
        );
        ingredientId = newIng.rows[0].id;
      }

      const expiration_date = await getExpirationDate(item.name, category);

      results.push({
        ingredient_id: ingredientId,
        name: item.name,
        quantity: item.quantity || 1,
        unit: item.unit || 'unit',
        category,
        expiration_date,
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
// fields left out of the body keep their current values.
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
          last_updated = CURRENT_TIMESTAMP
      WHERE id = $8 AND household_id = $9
      RETURNING *
    `, [fields.quantity, fields.unit, fields.expirationDate, fields.isStaple,
        fields.isFrozen, fields.frozenOn, fields.leadDays, id, req.householdId]);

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
