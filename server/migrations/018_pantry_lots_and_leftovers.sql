-- Pantry lots and leftovers.
--
-- The pantry used to hold one row per ingredient. It now holds lots: the same
-- ingredient can sit in the fridge (bought Tuesday), the freezer (frozen last
-- month) and the pantry at once, each with its own quantity and expiry.
-- Cooked food that's left over is tracked separately in `leftovers`.
--
-- Safe to re-run: every step checks before it changes anything.

ALTER TABLE pantry DROP CONSTRAINT IF EXISTS pantry_household_id_ingredient_id_key;

-- The location column is added and backfilled in one step, so a re-run
-- never moves a lot someone has since put somewhere else.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'pantry' AND column_name = 'storage_location'
  ) THEN
    ALTER TABLE pantry ADD COLUMN storage_location VARCHAR(20) NOT NULL DEFAULT 'pantry';

    UPDATE pantry p
    SET storage_location = CASE
          WHEN p.is_frozen THEN 'freezer'
          WHEN LOWER(COALESCE(i.category, '')) IN
               ('produce', 'dairy', 'meat', 'poultry', 'seafood', 'protein', 'proteins', 'deli', 'eggs', 'fresh')
            THEN 'fridge'
          ELSE 'pantry'
        END
    FROM ingredients i
    WHERE i.id = p.ingredient_id;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pantry_storage_location_check') THEN
    ALTER TABLE pantry ADD CONSTRAINT pantry_storage_location_check
      CHECK (storage_location IN ('fridge', 'freezer', 'pantry'));
  END IF;
END $$;

ALTER TABLE pantry ADD COLUMN IF NOT EXISTS lot_note VARCHAR(120);

CREATE INDEX IF NOT EXISTS idx_pantry_household_location ON pantry(household_id, storage_location);
CREATE INDEX IF NOT EXISTS idx_pantry_household_ingredient ON pantry(household_id, ingredient_id);

CREATE TABLE IF NOT EXISTS leftovers (
  id SERIAL PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  recipe_id INTEGER REFERENCES recipes(id) ON DELETE SET NULL,
  name VARCHAR(255) NOT NULL,
  servings_remaining DECIMAL(10, 2) NOT NULL CHECK (servings_remaining > 0),
  storage_location VARCHAR(20) NOT NULL DEFAULT 'fridge' CHECK (storage_location IN ('fridge', 'freezer')),
  cooked_on DATE NOT NULL DEFAULT CURRENT_DATE,
  expiration_date DATE,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_leftovers_household ON leftovers(household_id);
