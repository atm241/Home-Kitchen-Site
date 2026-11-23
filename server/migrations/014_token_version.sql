-- Signing out everywhere. Each login token carries the user's token_version
-- when it was issued; bumping the number (password change, "Sign out other
-- devices", a housemate resetting the password) makes every older token stop
-- working. Tokens issued before this column existed count as version 0.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
