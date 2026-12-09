import express, { Request, Response } from 'express';
import pool, { releaseClient } from '../config/database';
import { receiptSpend } from './budget';
import { syncPlanGroceryList } from '../services/planGrocery';
import { emitHouseholdSync } from '../services/householdEvents';
import {
  PlannerGoals, PlanMeal, Slot, SLOTS,
  loadContext, generatePlan, alternatives, summarize, recipeCard, addDays, weekStart, sortMeals, withReasons, PlannerContext,
} from '../services/mealPlanner';

const router = express.Router();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIODS = [7, 14, 30];

const today = () => new Date().toISOString().slice(0, 10);

function optInt(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function parseGoals(raw: unknown): PlannerGoals {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const slots = Array.isArray(b.meal_slots)
    ? SLOTS.filter((s) => (b.meal_slots as unknown[]).includes(s))
    : [...SLOTS];
  const budget = Number(b.budget_amount);
  return {
    start_date: typeof b.start_date === 'string' && DATE_RE.test(b.start_date) ? b.start_date : today(),
    period_days: PERIODS.includes(Number(b.period_days)) ? Number(b.period_days) : 7,
    daily_calories: optInt(b.daily_calories, 800, 6000),
    protein_goal: optInt(b.protein_goal, 1, 400),
    fiber_goal: optInt(b.fiber_goal, 1, 150),
    carbs_limit: optInt(b.carbs_limit, 1, 800),
    fat_limit: optInt(b.fat_limit, 1, 400),
    meal_slots: slots.length ? slots : ['dinner'],
    servings: optInt(b.servings, 1, 12) ?? 2,
    budget_amount: Number.isFinite(budget) && budget > 0 && budget < 100000 ? Math.round(budget * 100) / 100 : null,
  };
}

function parseMeals(raw: unknown, goals: PlannerGoals): PlanMeal[] {
  if (!Array.isArray(raw)) return [];
  const end = addDays(goals.start_date, goals.period_days - 1);
  return raw.flatMap((m) => {
    if (!m || typeof m !== 'object') return [];
    const o = m as Record<string, unknown>;
    const slot = String(o.slot) as Slot;
    const date = String(o.date);
    const recipeId = Number(o.recipe_id);
    if (!SLOTS.includes(slot) || !DATE_RE.test(date) || date < goals.start_date || date > end) return [];
    if (!Number.isInteger(recipeId) || recipeId <= 0) return [];
    return [{
      date, slot, recipe_id: recipeId,
      servings: optInt(o.servings, 1, 24) ?? goals.servings,
      pinned: !!o.pinned,
      existing_id: Number.isInteger(o.existing_id) ? (o.existing_id as number) : undefined,
    }];
  }).slice(0, 200);
}

function cards(meals: PlanMeal[], ctx: PlannerContext, extraIds: number[] = []) {
  const out: Record<number, ReturnType<typeof recipeCard>> = {};
  for (const id of [...meals.map((m) => m.recipe_id), ...extraIds]) {
    const r = ctx.recipes.get(id);
    if (r) out[id] = recipeCard(r);
  }
  return out;
}

async function contextFor(householdId: number, goals: PlannerGoals) {
  return loadContext(householdId, goals.start_date, addDays(goals.start_date, goals.period_days - 1));
}

/** Current budget window (rolls forward from the saved start) and receipt spend in it. */
async function budgetStatus(householdId: number, prefs: Record<string, unknown> | undefined) {
  if (!prefs || !prefs.budget_amount) return null;
  const period = Number(prefs.period_days) || 7;
  let start = (prefs.budget_start as string) || today();
  const now = today();
  while (addDays(start, period - 1) < now) start = addDays(start, period);
  const end = addDays(start, period - 1);
  const spent = await receiptSpend(householdId, start, end);
  const amount = parseFloat(String(prefs.budget_amount));
  return { amount, period_days: period, start_date: start, end_date: end, spent, remaining: Math.round((amount - spent) * 100) / 100 };
}

async function loadPrefs(householdId: number) {
  const r = await pool.query(
    `SELECT *, to_char(budget_start_date, 'YYYY-MM-DD') AS budget_start FROM meal_plan_preferences WHERE household_id = $1`,
    [householdId]
  );
  return r.rows[0] as Record<string, unknown> | undefined;
}

// Edit the household budget and daily goals without running the planner.
// This is THE budget: Plan, Grocery and Calendar all read it from /status,
// so there is one number everywhere. Fields not sent are left unchanged.
router.post('/budget', async (req: Request, res: Response) => {
  try {
    const householdId = req.householdId!;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const amountRaw = Number(b.budget_amount);
    const amount = Number.isFinite(amountRaw) && amountRaw > 0 && amountRaw < 100000
      ? Math.round(amountRaw * 100) / 100
      : null;
    const dailyCalories = optInt(b.daily_calories, 800, 6000);
    const proteinGoal = optInt(b.protein_goal, 1, 400);
    const carbsLimit = optInt(b.carbs_limit, 1, 800);
    const fatLimit = optInt(b.fat_limit, 1, 400);
    const periodDays = PERIODS.includes(Number(b.period_days)) ? Number(b.period_days) : null;

    await pool.query(
      `INSERT INTO meal_plan_preferences
         (household_id, period_days, budget_amount, budget_start_date, daily_calories, protein_goal,
          carbs_limit, fat_limit, updated_at)
       VALUES ($1, COALESCE($2, 30), $3, CASE WHEN $3::numeric IS NULL THEN NULL ELSE CURRENT_DATE END,
               $4, $5, $6, $7, CURRENT_TIMESTAMP)
       ON CONFLICT (household_id) DO UPDATE SET
         period_days = COALESCE($2, meal_plan_preferences.period_days),
         budget_amount = $3,
         -- Keep the current window when a budget already runs; start one today otherwise.
         budget_start_date = CASE
           WHEN $3::numeric IS NULL THEN NULL
           ELSE COALESCE(meal_plan_preferences.budget_start_date, CURRENT_DATE)
         END,
         daily_calories = $4, protein_goal = $5, carbs_limit = $6, fat_limit = $7,
         updated_at = CURRENT_TIMESTAMP`,
      [householdId, periodDays, amount, dailyCalories, proteinGoal, carbsLimit, fatLimit]
    );

    const prefs = await loadPrefs(householdId);
    res.json({
      preferences: parseGoals(prefs ? { ...prefs, start_date: today() } : { start_date: today() }),
      budget: await budgetStatus(householdId, prefs),
    });
  } catch (error) {
    console.error('Error saving budget:', error);
    res.status(500).json({ error: 'Failed to save budget' });
  }
});

// Saved goals (or defaults), cookbook size and budget status, for the Plan page and the planner form.
router.get('/status', async (req: Request, res: Response) => {
  try {
    const householdId = req.householdId!;
    const [prefs, countRes] = await Promise.all([
      loadPrefs(householdId),
      pool.query('SELECT COUNT(*)::int AS n FROM recipes WHERE household_id = $1', [householdId]),
    ]);
    const preferences = parseGoals(prefs ? {
      ...prefs,
      budget_amount: prefs.budget_amount,
      start_date: today(),
    } : { start_date: today() });
    res.json({
      saved: !!prefs,
      preferences,
      recipe_count: countRes.rows[0].n,
      budget: await budgetStatus(householdId, prefs),
    });
  } catch (error) {
    console.error('Error loading planner status:', error);
    res.status(500).json({ error: 'Failed to load planner' });
  }
});

router.post('/generate', async (req: Request, res: Response) => {
  try {
    const goals = parseGoals(req.body.goals);
    const ctx = await contextFor(req.householdId!, goals);
    if (ctx.recipes.size === 0) {
      return res.status(422).json({ error: 'Save a few recipes to your cookbook first, then Simmer can plan with them.' });
    }
    const pinned = parseMeals(req.body.pinned, goals);
    const seed = Number.isInteger(req.body.seed) ? req.body.seed : undefined;
    const { meals, warnings, suggestStaples } = generatePlan(goals, ctx, { pinned, keepExisting: req.body.keep_existing !== false, seed });
    // Offer the budget staples pack only to households that don't have it yet.
    const hasPack = suggestStaples && (await pool.query(
      "SELECT 1 FROM recipes WHERE household_id = $1 AND source_platform = 'simmer' LIMIT 1",
      [req.householdId]
    )).rows.length > 0;
    res.json({
      meals, recipes: cards(meals, ctx), summary: summarize(meals, goals, ctx), warnings,
      suggest_staples: suggestStaples && !hasPack,
    });
  } catch (error) {
    console.error('Error generating meal plan:', error);
    res.status(500).json({ error: 'Failed to build a meal plan' });
  }
});

// Recompute totals after the person edits the draft.
router.post('/evaluate', async (req: Request, res: Response) => {
  try {
    const goals = parseGoals(req.body.goals);
    const ctx = await contextFor(req.householdId!, goals);
    const meals = withReasons(sortMeals(parseMeals(req.body.meals, goals).filter((m) => ctx.recipes.has(m.recipe_id))), goals, ctx);
    res.json({ meals, recipes: cards(meals, ctx), summary: summarize(meals, goals, ctx) });
  } catch (error) {
    console.error('Error evaluating meal plan:', error);
    res.status(500).json({ error: 'Failed to update the plan' });
  }
});

router.post('/alternatives', async (req: Request, res: Response) => {
  try {
    const goals = parseGoals(req.body.goals);
    const slot = String(req.body.slot) as Slot;
    const date = String(req.body.date);
    if (!SLOTS.includes(slot) || !DATE_RE.test(date)) return res.status(400).json({ error: 'date and slot are required' });
    const ctx = await contextFor(req.householdId!, goals);
    const meals = parseMeals(req.body.meals, goals);
    const ids = alternatives(meals, { date, slot }, goals, ctx);
    res.json({ recipe_ids: ids, recipes: cards([], ctx, ids) });
  } catch (error) {
    console.error('Error finding alternatives:', error);
    res.status(500).json({ error: 'Failed to find other recipes' });
  }
});

// Save the plan: create the meals, remember the goals, and optionally fill the grocery list.
router.post('/commit', async (req: Request, res: Response) => {
  const householdId = req.householdId!;
  const goals = parseGoals(req.body.goals);
  const addToGrocery = req.body.add_to_grocery !== false;
  const client = await pool.connect();
  try {
    const ctx = await contextFor(householdId, goals);
    const meals = parseMeals(req.body.meals, goals).filter((m) => !m.existing_id && ctx.recipes.has(m.recipe_id));

    await client.query('BEGIN');

    for (const m of meals) {
      await client.query(
        `INSERT INTO scheduled_meals (household_id, recipe_id, meal_date, meal_type, servings)
         VALUES ($1, $2, $3, $4, $5)`,
        [householdId, m.recipe_id, m.date, m.slot, m.servings]
      );
    }

    await client.query(
      `INSERT INTO meal_plan_preferences
         (household_id, period_days, budget_amount, budget_start_date, daily_calories, protein_goal, fiber_goal,
          carbs_limit, fat_limit, meal_slots, servings, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
       ON CONFLICT (household_id) DO UPDATE SET
         period_days = EXCLUDED.period_days, budget_amount = EXCLUDED.budget_amount,
         -- Saving a plan keeps a running budget window, as POST /budget does.
         budget_start_date = CASE
           WHEN EXCLUDED.budget_amount IS NULL THEN NULL
           ELSE COALESCE(meal_plan_preferences.budget_start_date, EXCLUDED.budget_start_date)
         END,
         daily_calories = EXCLUDED.daily_calories,
         protein_goal = EXCLUDED.protein_goal, fiber_goal = EXCLUDED.fiber_goal,
         carbs_limit = EXCLUDED.carbs_limit, fat_limit = EXCLUDED.fat_limit,
         meal_slots = EXCLUDED.meal_slots, servings = EXCLUDED.servings, updated_at = CURRENT_TIMESTAMP`,
      [householdId, goals.period_days, goals.budget_amount, goals.budget_amount ? goals.start_date : null,
       goals.daily_calories, goals.protein_goal, goals.fiber_goal, goals.carbs_limit, goals.fat_limit,
       goals.meal_slots, goals.servings]
    );

    // Keep the month's daily goals in sync so Plan and Calendar show the same targets.
    await client.query(
      `INSERT INTO monthly_budgets (household_id, month, budget_amount, calorie_budget, protein_goal, carbs_goal, fat_goal)
       VALUES ($1, $2, 0, $3, $4, $5, $6)
       ON CONFLICT (household_id, month) DO UPDATE SET
         calorie_budget = EXCLUDED.calorie_budget, protein_goal = EXCLUDED.protein_goal,
         carbs_goal = EXCLUDED.carbs_goal, fat_goal = EXCLUDED.fat_goal`,
      [householdId, goals.start_date.slice(0, 7), goals.daily_calories, goals.protein_goal, goals.carbs_limit, goals.fat_limit]
    );

    let groceryAdded = 0;
    const listWeek = weekStart(goals.start_date);
    if (addToGrocery && meals.length > 0) {
      groceryAdded = await syncPlanGroceryList(client, householdId, meals, listWeek, { refreshGeneratedRows: false });
    }

    await client.query('COMMIT');
    if (meals.length > 0) emitHouseholdSync(householdId, 'meals', req.userId);
    if (groceryAdded > 0) emitHouseholdSync(householdId, 'grocery', req.userId);
    res.status(201).json({ created: meals.length, grocery_added: groceryAdded, week_start_date: listWeek });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error saving meal plan:', error);
    res.status(500).json({ error: 'Failed to save the plan' });
  } finally {
    await releaseClient(client);
  }
});

export default router;
