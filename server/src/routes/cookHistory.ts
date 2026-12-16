import express, { Request, Response } from 'express';
import pool, { releaseClient } from '../config/database';
import { intInRange, isOptionalDate } from '../utils/validate';
import { restoreCook, takeFromLot } from '../services/cookDeduction';
import { belongsToHousehold } from '../utils/ownership';
import { pantryMultiMatcher, PantryRow } from '../services/pantryMatch';
import { convertQuantityForNames, normalizeUnit } from '../services/unitConversion';
import { isLeftoverLocation, leftoverShelfDays, LeftoverLocation } from '../services/storageLocation';
import { emitHouseholdSync } from '../services/householdEvents';

const router = express.Router();
const MAX_SERVINGS = 1000;
const MAX_DEDUCTIONS = 200;
const MAX_NOTES = 2000;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A positive number up to `max`, or null. */
function positive(value: unknown, max: number): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= max ? n : null;
}

type Lot = PantryRow & { id: number; storage_location: string; expiration_date: string | null };

// What cooking a recipe would use up: each ingredient matched to the pantry
// lot it should come out of (fridge soonest-expiring, then pantry, then
// freezer), with the amount to take off in that lot's own unit. Nothing is
// changed; the app shows this as a checklist and sends the picks back with
// POST / below.
router.post('/preview-deduction', async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const recipeId = intInRange(body.recipe_id, 1, 2147483647);
  const servingsGiven = body.servings_cooked !== undefined && body.servings_cooked !== null;
  const servingsCooked = servingsGiven ? positive(body.servings_cooked, MAX_SERVINGS) : null;
  if (recipeId === null || (servingsGiven && servingsCooked === null)) {
    return res.status(400).json({ error: `recipe_id and an optional servings_cooked (up to ${MAX_SERVINGS}) are required` });
  }
  try {
    const recipe = (await pool.query(
      'SELECT id, name, servings FROM recipes WHERE id = $1 AND household_id = $2',
      [recipeId, req.householdId]
    )).rows[0];
    if (!recipe) return res.status(404).json({ error: 'Recipe not found' });

    const [ingredients, pantry] = await Promise.all([
      pool.query(
        `SELECT ri.ingredient_id, i.name, ri.quantity, ri.unit
         FROM recipe_ingredients ri JOIN ingredients i ON i.id = ri.ingredient_id
         WHERE ri.recipe_id = $1
         ORDER BY ri.id`,
        [recipeId]
      ),
      pool.query(
        `SELECT p.id, p.ingredient_id, i.name, p.quantity, p.unit, p.is_staple,
                p.storage_location, p.expiration_date, p.is_frozen
         FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id
         WHERE p.household_id = $1 AND (p.is_staple OR p.quantity IS NULL OR p.quantity > 0)`,
        [req.householdId]
      ),
    ]);

    const recipeServings = Math.max(1, Number(recipe.servings) || 1);
    const cooked = servingsCooked ?? recipeServings;
    const scale = cooked / recipeServings;
    const findLots = pantryMultiMatcher<Lot>(pantry.rows);
    // What each lot has left after earlier lines, so two lines of the same
    // recipe can't both claim the same stock.
    const left = new Map<number, number | null>();
    const remainingIn = (lot: Lot) =>
      left.has(lot.id) ? left.get(lot.id)! : lot.quantity === null ? null : Number(lot.quantity);

    const items = ingredients.rows.map((ing) => {
      const required = ing.quantity === null ? null : round2(Number(ing.quantity) * scale);
      const requiredUnit = normalizeUnit(ing.unit);
      const names = [ing.name];
      const convert = (lot: Lot) => required === null
        ? null
        : convertQuantityForNames(required, requiredUnit, lot.unit, [...names, lot.name]);

      const lots = findLots(Number(ing.ingredient_id), ing.name).filter((lot) => {
        const remaining = remainingIn(lot);
        return lot.is_staple || remaining === null || remaining > 0;
      });
      // The first lot in use order whose amount can be worked out, else the first.
      const lot = lots.find((candidate) => remainingIn(candidate) !== null && convert(candidate) !== null) ?? lots[0];

      let suggested: number | null = null;
      const converted = lot ? convert(lot) : null;
      if (lot && converted !== null) {
        const remaining = remainingIn(lot);
        suggested = round2(remaining === null ? converted : Math.min(converted, remaining));
        if (remaining !== null) left.set(lot.id, Math.max(0, remaining - suggested));
      }

      const matchedLot = lot ? {
        pantry_id: lot.id,
        ingredient_name: lot.name,
        storage_location: lot.storage_location,
        quantity: lot.quantity === null ? null : Number(lot.quantity),
        unit: lot.unit,
        is_staple: Boolean(lot.is_staple),
        expiration_date: lot.expiration_date,
      } : null;

      return {
        ingredient_id: Number(ing.ingredient_id),
        ingredient_name: ing.name,
        required_quantity: required,
        required_unit: requiredUnit,
        matched_lot: matchedLot,
        suggested_deduct: suggested,
        deduct_unit: lot ? lot.unit : null,
        selected_by_default: Boolean(matchedLot && !matchedLot.is_staple),
        convertible: converted !== null,
      };
    });

    res.json({
      recipe_id: Number(recipe.id),
      recipe_name: recipe.name,
      recipe_servings: Number(recipe.servings),
      servings_cooked: cooked,
      items,
    });
  } catch (error) {
    console.error('Error previewing pantry deduction:', error);
    res.status(500).json({ error: 'Failed to preview pantry deduction' });
  }
});

interface Deduction { pantry_id: number; deduct_quantity: number | null; remove_lot: boolean }
interface LeftoverInput { servings: number; storage_location: LeftoverLocation; expiration_date: string | null; notes: string | null }

function parseDeductions(value: unknown): Deduction[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_DEDUCTIONS) return `deductions must be a list of at most ${MAX_DEDUCTIONS}`;
  const parsed: Deduction[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return 'each deduction must be an object';
    const pantryId = intInRange(entry.pantry_id, 1, 2147483647);
    if (pantryId === null) return 'each deduction needs a pantry_id';
    let quantity: number | null = null;
    if (entry.deduct_quantity !== undefined && entry.deduct_quantity !== null) {
      quantity = typeof entry.deduct_quantity === 'boolean' ? NaN : Number(entry.deduct_quantity);
      if (!Number.isFinite(quantity) || quantity < 0 || quantity > 99999) return 'deduct_quantity must be between 0 and 99999';
    }
    if (entry.remove_lot !== undefined && typeof entry.remove_lot !== 'boolean') return 'remove_lot must be true or false';
    parsed.push({ pantry_id: pantryId, deduct_quantity: quantity, remove_lot: entry.remove_lot === true });
  }
  return parsed;
}

function parseLeftover(value: unknown): LeftoverInput | null | string {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return 'leftover must be an object';
  const input = value as Record<string, unknown>;
  const servings = positive(input.servings, MAX_SERVINGS);
  if (servings === null) return `leftover.servings must be more than 0 and at most ${MAX_SERVINGS}`;
  const location = input.storage_location ?? 'fridge';
  if (!isLeftoverLocation(location)) return "leftover.storage_location must be 'fridge' or 'freezer'";
  if (!isOptionalDate(input.expiration_date)) return 'leftover.expiration_date must be YYYY-MM-DD';
  if (input.notes !== undefined && input.notes !== null &&
      (typeof input.notes !== 'string' || input.notes.length > MAX_NOTES)) {
    return `leftover.notes must be text (at most ${MAX_NOTES} characters)`;
  }
  return {
    servings,
    storage_location: location,
    expiration_date: (input.expiration_date as string) || null,
    notes: typeof input.notes === 'string' ? input.notes.trim() || null : null,
  };
}

// Get cook history (most recent first)
router.get('/', async (req: Request, res: Response) => {
  try {
    const limit = req.query.limit === undefined ? 50 : intInRange(req.query.limit, 1, 500);
    if (limit === null) return res.status(400).json({ error: 'limit must be 1–500' });
    const result = await pool.query(
      `SELECT ch.*, r.image_url, r.category, r.calories
       FROM cook_history ch
       LEFT JOIN recipes r ON ch.recipe_id = r.id
       WHERE ch.household_id = $1
       ORDER BY ch.cooked_at DESC
       LIMIT $2`,
      [req.householdId, limit]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching cook history:', error);
    res.status(500).json({ error: 'Failed to fetch cook history' });
  }
});

// Log a cook event. Optionally, in the same transaction: take what was used
// out of the pantry (`deductions`, usually the picks from preview-deduction)
// and put what's left over in the fridge or freezer (`leftover`). Pantry ids
// that aren't this household's, or are already gone, are skipped.
router.post('/', async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const { recipe_id, recipe_name, servings_cooked } = body;
  if (!recipe_name) return res.status(400).json({ error: 'recipe_name is required' });
  const deductions = parseDeductions(body.deductions);
  if (typeof deductions === 'string') return res.status(400).json({ error: deductions });
  const leftover = parseLeftover(body.leftover);
  if (typeof leftover === 'string') return res.status(400).json({ error: leftover });

  const client = await pool.connect();
  try {
    if (recipe_id != null && !(await belongsToHousehold(client, 'recipes', recipe_id, req.householdId))) {
      return res.status(404).json({ error: 'Recipe not found' });
    }

    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO cook_history (household_id, recipe_id, recipe_name, servings_cooked)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.householdId, recipe_id ?? null, recipe_name, servings_cooked ?? null]
    );

    const cook = { householdId: req.householdId!, userId: req.userId, recipeId: result.rows[0].recipe_id, cookHistoryId: result.rows[0].id };
    let deductedCount = 0;
    for (const deduction of deductions) {
      if (await takeFromLot(client, cook, deduction)) deductedCount++;
    }

    let leftoverRow = null;
    if (leftover) {
      leftoverRow = (await client.query(
        `INSERT INTO leftovers (household_id, recipe_id, name, servings_remaining, storage_location, expiration_date, notes)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE + $7::int), $8)
         RETURNING *`,
        [req.householdId, recipe_id ?? null, String(recipe_name).slice(0, 255), leftover.servings,
          leftover.storage_location, leftover.expiration_date, leftoverShelfDays(leftover.storage_location),
          leftover.notes]
      )).rows[0];
    }

    if (leftoverRow) {
      // So undoing the cook takes the leftovers back out too.
      await client.query('UPDATE cook_history SET leftover_id = $1 WHERE id = $2', [leftoverRow.id, cook.cookHistoryId]);
    }

    await client.query('COMMIT');
    if (deductedCount > 0) emitHouseholdSync(req.householdId!, 'pantry', req.userId);
    if (leftoverRow) emitHouseholdSync(req.householdId!, 'leftovers', req.userId);
    res.status(201).json({ ...result.rows[0], deducted_count: deductedCount, leftover: leftoverRow });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error logging cook history:', error);
    res.status(500).json({ error: 'Failed to log cook history' });
  } finally {
    await releaseClient(client);
  }
});

// Delete a cook history entry. With ?restore=true (the Undo right after
// logging), whatever the cook took out of the pantry goes back in.
router.delete('/:id', async (req: Request, res: Response) => {
  const id = intInRange(req.params.id, 1, 2147483647);
  if (id === null) return res.status(400).json({ error: 'Invalid ID' });
  const restore = req.query.restore === 'true' || req.query.restore === '1';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT id FROM cook_history WHERE id = $1 AND household_id = $2 FOR UPDATE',
      [id, req.householdId]
    );
    if (found.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cook history entry not found' });
    }
    const restored = restore ? await restoreCook(client, req.householdId!, id) : 0;
    await client.query('DELETE FROM cook_history WHERE id = $1', [id]);
    await client.query('COMMIT');
    if (restore) {
      emitHouseholdSync(req.householdId!, 'pantry', req.userId);
      emitHouseholdSync(req.householdId!, 'leftovers', req.userId);
    }
    res.json({ message: 'Deleted', restored });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error deleting cook history entry:', error);
    res.status(500).json({ error: 'Failed to delete cook history entry' });
  } finally {
    await releaseClient(client);
  }
});

export default router;
