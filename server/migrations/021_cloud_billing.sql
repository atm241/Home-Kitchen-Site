-- Simmer Cloud household subscription & trial state.
-- Unused in self-hosted mode (every household is free and active).
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS household_subscriptions (
  household_id INTEGER PRIMARY KEY REFERENCES households(id) ON DELETE CASCADE,
  plan VARCHAR(32) NOT NULL DEFAULT 'trial' CHECK (plan IN ('trial', 'cloud', 'free', 'past_due', 'canceled')),
  status VARCHAR(32) NOT NULL DEFAULT 'trialing',
  stripe_customer_id VARCHAR(255) UNIQUE,
  stripe_subscription_id VARCHAR(255) UNIQUE,
  trial_ends_at TIMESTAMP WITH TIME ZONE,
  current_period_end TIMESTAMP WITH TIME ZONE,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
