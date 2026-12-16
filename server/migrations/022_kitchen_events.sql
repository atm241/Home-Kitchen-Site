-- The household's food log: what came into the pantry, what cooking used up,
-- and what was thrown away. Rows are written alongside the pantry change they
-- describe, so the pantry can later be explained (and learned from) instead
-- of being a bare snapshot.
--
-- item_name is a copy, so the history still reads correctly after an
-- ingredient is renamed or deleted. details holds the pantry row as it was
-- when an event removed it, so undoing a cook can put it back exactly.
CREATE TABLE IF NOT EXISTS kitchen_events (
    id BIGSERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind VARCHAR(20) NOT NULL CONSTRAINT kitchen_events_kind_check CHECK (kind IN ('stocked', 'used', 'tossed')),
    ingredient_id INTEGER REFERENCES ingredients(id) ON DELETE SET NULL,
    item_name TEXT NOT NULL,
    quantity DECIMAL(10, 2),
    unit VARCHAR(50),
    recipe_id INTEGER REFERENCES recipes(id) ON DELETE SET NULL,
    cook_history_id INTEGER REFERENCES cook_history(id) ON DELETE SET NULL,
    details JSONB,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_kitchen_events_household_created ON kitchen_events(household_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kitchen_events_cook ON kitchen_events(cook_history_id) WHERE cook_history_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kitchen_events_ingredient ON kitchen_events(ingredient_id) WHERE ingredient_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kitchen_events_recipe ON kitchen_events(recipe_id) WHERE recipe_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kitchen_events_user ON kitchen_events(user_id) WHERE user_id IS NOT NULL;

-- A cook can put what's left over in the fridge or freezer (leftovers, from
-- 018_pantry_lots_and_leftovers). Undoing the cook takes that back out too.
ALTER TABLE cook_history ADD COLUMN IF NOT EXISTS leftover_id INTEGER REFERENCES leftovers(id) ON DELETE SET NULL;
