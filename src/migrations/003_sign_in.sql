-- Local accounts, sessions, invite and password-reset links. These tables are
-- reached only by the accounts code as the connecting role; chore_app has no
-- access to them.

ALTER TABLE users ADD COLUMN password_hash text;

-- Requests working on household data must never see password hashes.
REVOKE SELECT ON users FROM chore_app;
GRANT SELECT (id, email, created_at) ON users TO chore_app;

-- Only hashes of tokens are stored, here and below.
CREATE TABLE sessions (
  token_hash   text PRIMARY KEY,
  user_id      integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   bigint NOT NULL,
  last_seen_at bigint NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE invites (
  token_hash   text PRIMARY KEY,
  household_id integer NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('parent', 'kid')),
  created_by   integer NOT NULL,
  expires_at   bigint NOT NULL,
  FOREIGN KEY (household_id, created_by) REFERENCES memberships (household_id, id) ON DELETE CASCADE
);
ALTER TABLE invites ENABLE ROW LEVEL SECURITY;

CREATE TABLE password_resets (
  token_hash text PRIMARY KEY,
  user_id    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by integer REFERENCES memberships(id) ON DELETE CASCADE, -- NULL: the server command
  expires_at bigint NOT NULL
);

-- Wrong-password counter per sign-in name (whether or not it exists).
CREATE TABLE login_attempts (
  key      text PRIMARY KEY,
  failures integer NOT NULL,
  next_at  bigint NOT NULL,
  last_at  bigint NOT NULL
);
