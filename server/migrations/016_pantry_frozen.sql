-- Frozen stock is a flag on the pantry row rather than a separate table, so
-- grocery generation and the planner count it like any other pantry item and
-- scheduled meals can still prompt thawing.
ALTER TABLE pantry ADD COLUMN IF NOT EXISTS is_frozen BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pantry ADD COLUMN IF NOT EXISTS frozen_on DATE;
ALTER TABLE pantry ADD COLUMN IF NOT EXISTS thaw_lead_days SMALLINT NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pantry_thaw_lead_days_check') THEN
    ALTER TABLE pantry ADD CONSTRAINT pantry_thaw_lead_days_check CHECK (thaw_lead_days BETWEEN 0 AND 7);
  END IF;

  -- An earlier, never-deployed version of this migration kept frozen food in
  -- its own freezer_items table. Fold any such rows into the pantry.
  IF to_regclass('public.freezer_items') IS NOT NULL THEN
    INSERT INTO pantry (household_id, ingredient_id, quantity, unit, is_frozen, frozen_on, thaw_lead_days, last_updated)
    SELECT household_id, ingredient_id, quantity, unit, TRUE, frozen_on, thaw_lead_days, CURRENT_TIMESTAMP
    FROM freezer_items
    ON CONFLICT (household_id, ingredient_id) DO UPDATE SET
      quantity = EXCLUDED.quantity,
      unit = EXCLUDED.unit,
      is_frozen = TRUE,
      frozen_on = EXCLUDED.frozen_on,
      thaw_lead_days = EXCLUDED.thaw_lead_days,
      last_updated = CURRENT_TIMESTAMP;
    DROP TABLE freezer_items;
  END IF;
END $$;
