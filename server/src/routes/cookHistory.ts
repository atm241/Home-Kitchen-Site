import express, { Request, Response } from 'express';
import pool, { releaseClient } from '../config/database';
import { applyCookDeductions, parseDeductions, planCookDeduction, restoreCook } from '../services/cookDeduction';
import { intInRange } from '../utils/validate';
import { belongsToHousehold } from '../utils/ownership';

const router = express.Router();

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

// Suggested pantry deductions for cooking a recipe, for the cook to review
// before logging it.
router.post('/preview', async (req: Request, res: Response) => {
  const recipeId = intInRange(req.body?.recipe_id, 1, 2147483647);
  const servings = Number(req.body?.servings_cooked);
  if (recipeId === null || !Number.isFinite(servings) || servings <= 0 || servings > 1000) {
    return res.status(400).json({ error: 'recipe_id and servings_cooked (more than 0, up to 1000) are required' });
  }
  try {
    const rows = await planCookDeduction(pool, req.householdId!, recipeId, servings);
    if (!rows) return res.status(404).json({ error: 'Recipe not found' });
    res.json({ rows });
  } catch (error) {
    console.error('Error planning pantry deductions:', error);
    res.status(500).json({ error: 'Failed to check the pantry' });
  }
});

// Log a cook, and take what it used out of the pantry in the same
// transaction. deductions are [{ pantry_id, quantity }] in the pantry's units.
router.post('/', async (req: Request, res: Response) => {
  const { recipe_id, recipe_name, servings_cooked } = req.body ?? {};
  if (!recipe_name || typeof recipe_name !== 'string') return res.status(400).json({ error: 'recipe_name is required' });
  const deductions = parseDeductions(req.body?.deductions);
  if (deductions === null) {
    return res.status(400).json({ error: 'deductions must be a list of { pantry_id, quantity } with quantities 0–99999' });
  }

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
    const entry = result.rows[0];
    const used = await applyCookDeductions(
      client,
      { householdId: req.householdId!, userId: req.userId, recipeId: entry.recipe_id, cookHistoryId: entry.id },
      deductions
    );
    await client.query('COMMIT');
    res.status(201).json({ ...entry, pantry_used: used });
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
