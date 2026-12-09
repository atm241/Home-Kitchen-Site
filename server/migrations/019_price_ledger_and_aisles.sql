-- Personal price ledger and store aisle routing.
--
-- ingredient_price_history: what this household actually paid, one row per
-- priced line on a scanned receipt. It answers "where did I last buy eggs,
-- and where were they cheapest?" and fills in estimates for stores the
-- Kroger API doesn't cover.
--
-- kroger_price_cache.aisle: the shelf location Kroger reports for the matched
-- product, so the grocery list can be walked in store order.
--
-- store_aisle_orders: the household's own order for walking a store's aisles.
--
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS ingredient_price_history (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    ingredient_id INTEGER REFERENCES ingredients(id) ON DELETE SET NULL,
    ingredient_name VARCHAR(255) NOT NULL,
    ingredient_key VARCHAR(255) NOT NULL,
    store_name VARCHAR(100) NOT NULL,
    price DECIMAL(10, 2) NOT NULL CHECK (price >= 0),
    quantity DECIMAL(10, 2),
    unit VARCHAR(50),
    unit_price DECIMAL(10, 4),
    package_size VARCHAR(100),
    observed_on DATE NOT NULL DEFAULT CURRENT_DATE,
    receipt_id INTEGER REFERENCES grocery_receipts(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_price_history_household_key
    ON ingredient_price_history(household_id, ingredient_key, observed_on DESC);

ALTER TABLE kroger_price_cache ADD COLUMN IF NOT EXISTS aisle VARCHAR(100);

CREATE TABLE IF NOT EXISTS store_aisle_orders (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    store_name VARCHAR(100) NOT NULL,
    aisle_order TEXT[] NOT NULL DEFAULT '{}',
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(household_id, store_name)
);
