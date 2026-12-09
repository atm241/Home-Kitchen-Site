-- Web Push alerts: thaw reminders and "use it up" digests.
--
-- push_vapid_keys: the server's own VAPID key pair, generated on first use
-- when VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY aren't set. One row, ever.
--
-- push_subscriptions: one row per browser/device that allowed notifications,
-- with the hour (in its own timezone) it wants the daily digest.
--
-- push_sent_log: what was already sent to a subscription on a given local
-- day, so a digest that runs twice in the hour never repeats itself.
--
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS push_vapid_keys (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id SERIAL PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  notify_hour SMALLINT NOT NULL DEFAULT 8 CHECK (notify_hour BETWEEN 0 AND 23),
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_household ON push_subscriptions(household_id);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS push_sent_log (
  id SERIAL PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  kind VARCHAR(32) NOT NULL,
  ref_key VARCHAR(120) NOT NULL,
  sent_on DATE NOT NULL DEFAULT CURRENT_DATE,
  UNIQUE(subscription_id, kind, ref_key, sent_on)
);
