// Your data, on your terms: download everything, or delete your account.
import express, { Request, Response } from 'express';
import pool, { releaseClient } from '../config/database';
import { comparePassword } from '../utils/auth';
import { deleteUploadedImage, isManagedUploadUrl } from '../services/storageAdapter';

const router = express.Router();

// Everything the household has saved, as one JSON file. Recipe photos are
// listed by their address rather than included.
router.get('/export', async (req: Request, res: Response) => {
  const h = req.householdId;
  try {
    const q = async (sql: string) => (await pool.query(sql, [h])).rows;
    const [household, members, recipes, ingredients, meals, pantry, grocery, cooked, receipts, plan, events, weekly, monthly, leftovers, priceHistory, aisleOrders, foodLog] = await Promise.all([
      q('SELECT name, kroger_store_name AS store_name, kroger_location_id AS store_location_id, created_at FROM households WHERE id = $1'),
      q('SELECT name, email, created_at FROM users WHERE household_id = $1 ORDER BY id'),
      q(`SELECT id, name, description, source_url, source_platform, source_author, category, servings,
                prep_time, cook_time, instructions, calories, protein, carbs, fat, fiber, image_url,
                is_favorite, dietary_tags, difficulty, personal_notes, created_at, updated_at
         FROM recipes WHERE household_id = $1 ORDER BY id`),
      q(`SELECT ri.recipe_id, i.name, ri.quantity, ri.unit, ri.notes
         FROM recipe_ingredients ri JOIN recipes r ON r.id = ri.recipe_id JOIN ingredients i ON i.id = ri.ingredient_id
         WHERE r.household_id = $1 ORDER BY ri.id`),
      q(`SELECT to_char(sm.meal_date, 'YYYY-MM-DD') AS date, sm.meal_type, r.name AS recipe, sm.servings, sm.notes
         FROM scheduled_meals sm LEFT JOIN recipes r ON r.id = sm.recipe_id
         WHERE sm.household_id = $1 ORDER BY sm.meal_date, sm.id`),
      q(`SELECT i.name, i.category, p.quantity, p.unit, p.expiration_date, p.is_staple,
                p.is_frozen, p.frozen_on, p.thaw_lead_days, p.storage_location, p.lot_note
         FROM pantry p JOIN ingredients i ON i.id = p.ingredient_id WHERE p.household_id = $1 ORDER BY i.name, p.id`),
      q(`SELECT gl.week_start_date, i.name, gl.quantity, gl.unit, gl.is_purchased
         FROM grocery_list gl JOIN ingredients i ON i.id = gl.ingredient_id
         WHERE gl.household_id = $1 ORDER BY gl.week_start_date, i.name`),
      q('SELECT recipe_name, servings_cooked, cooked_at FROM cook_history WHERE household_id = $1 ORDER BY cooked_at'),
      q('SELECT total, store_name, purchased_on FROM grocery_receipts WHERE household_id = $1 ORDER BY purchased_on'),
      q(`SELECT period_days, budget_amount, budget_start_date, daily_calories, protein_goal, fiber_goal,
                carbs_limit, fat_limit, meal_slots, servings
         FROM meal_plan_preferences WHERE household_id = $1`),
      q('SELECT title, event_date, event_type, meal_type, notes FROM calendar_events WHERE household_id = $1 ORDER BY event_date'),
      q(`SELECT week_start_date, budget_amount, estimated_cost, actual_cost, calorie_budget
         FROM budgets WHERE household_id = $1 ORDER BY week_start_date`),
      q(`SELECT month, budget_amount, calorie_budget, protein_goal, carbs_goal, fat_goal
         FROM monthly_budgets WHERE household_id = $1 ORDER BY month`),
      q(`SELECT l.name, r.name AS recipe, l.servings_remaining, l.storage_location, l.cooked_on,
                l.expiration_date, l.notes, l.created_at
         FROM leftovers l LEFT JOIN recipes r ON r.id = l.recipe_id AND r.household_id = l.household_id
         WHERE l.household_id = $1 ORDER BY l.cooked_on, l.id`),
      q(`SELECT ingredient_name, store_name, price, quantity, unit, unit_price, package_size,
                to_char(observed_on, 'YYYY-MM-DD') AS observed_on
         FROM ingredient_price_history WHERE household_id = $1 ORDER BY observed_on, id`),
      q('SELECT store_name, aisle_order, updated_at FROM store_aisle_orders WHERE household_id = $1 ORDER BY store_name'),
      q(`SELECT e.kind, e.item_name, e.quantity, e.unit, r.name AS recipe, u.name AS by, e.created_at
         FROM kitchen_events e LEFT JOIN recipes r ON r.id = e.recipe_id LEFT JOIN users u ON u.id = e.user_id
         WHERE e.household_id = $1 ORDER BY e.created_at, e.id`),
    ]);

    const byRecipe = new Map<number, unknown[]>();
    for (const { recipe_id, ...ing } of ingredients) {
      byRecipe.set(recipe_id, [...(byRecipe.get(recipe_id) || []), ing]);
    }

    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="simmer-export-${date}.json"`);
    res.json({
      exported_at: new Date().toISOString(),
      household: household[0] ?? null,
      members,
      recipes: recipes.map(({ id, ...r }) => ({ ...r, ingredients: byRecipe.get(id) || [] })),
      meal_plan: meals,
      pantry,
      leftovers,
      grocery_list: grocery,
      cook_history: cooked,
      receipts,
      plan_settings: plan[0] ?? null,
      calendar_events: events,
      weekly_budgets: weekly,
      monthly_budgets: monthly,
      price_history: priceHistory,
      store_aisle_orders: aisleOrders,
      food_log: foodLog,
    });
  } catch (error) {
    console.error('Error exporting data:', error);
    res.status(500).json({ error: 'Failed to export your data' });
  }
});

// Delete your account. Your household's recipes and lists stay for the
// others in it; if you're the last one, the whole household goes with you.
// Asks for the password again so a phone left unlocked can't do this.
router.delete('/', async (req: Request, res: Response) => {
  const { password } = req.body || {};
  if (typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'Enter your password to delete your account' });
  }
  const client = await pool.connect();
  try {
    const me = await client.query('SELECT password_hash FROM users WHERE id = $1', [req.userId]);
    // 400 rather than 401, so the app's "logged out" handling doesn't kick in mid-form.
    if (!me.rows[0] || !(await comparePassword(password, me.rows[0].password_hash))) {
      return res.status(400).json({ error: 'Your password is incorrect' });
    }

    await client.query('BEGIN');
    // Lock the household's members so two people leaving at once can't each
    // think someone else is staying.
    const members = await client.query('SELECT id FROM users WHERE household_id = $1 FOR UPDATE', [req.householdId]);
    const lastMember = members.rows.length <= 1;
    let photos: string[] = [];
    if (lastMember) {
      photos = (await client.query(
        'SELECT image_url FROM recipes WHERE household_id = $1 AND image_url IS NOT NULL',
        [req.householdId]
      )).rows
        .map((r) => r.image_url as string)
        .filter((url) => isManagedUploadUrl(url));
      // Everything the household owns cascades from this row.
      await client.query('DELETE FROM households WHERE id = $1', [req.householdId]);
    } else {
      await client.query('DELETE FROM users WHERE id = $1', [req.userId]);
    }
    await client.query('COMMIT');

    // Uploaded recipe photos live outside Postgres (local disk or S3/R2).
    for (const url of photos) {
      const stillUsed = await pool.query('SELECT 1 FROM recipes WHERE image_url = $1 LIMIT 1', [url]);
      if (stillUsed.rows.length === 0) {
        deleteUploadedImage(url).catch(() => {});
      }
    }
    res.json({ deleted: lastMember ? 'household' : 'account' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error deleting account:', error);
    res.status(500).json({ error: 'Failed to delete your account' });
  } finally {
    await releaseClient(client);
  }
});

export default router;
