CREATE TABLE IF NOT EXISTS freezer_items (
  id SERIAL PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  ingredient_id INTEGER NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
  quantity DECIMAL(10, 2) NOT NULL DEFAULT 1,
  unit VARCHAR(50) NOT NULL DEFAULT 'count',
  frozen_on DATE NOT NULL DEFAULT CURRENT_DATE,
  thaw_lead_days SMALLINT NOT NULL DEFAULT 1 CHECK (thaw_lead_days BETWEEN 0 AND 7),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (household_id, ingredient_id)
);

CREATE INDEX IF NOT EXISTS idx_freezer_items_household
  ON freezer_items (household_id);
