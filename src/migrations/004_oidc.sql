-- Single sign-on identities, and the short-lived state of a sign-in in progress.
-- Reached only by the accounts code, never by chore_app.

-- Lets household queries tell who has a password without reading the hash.
ALTER TABLE users ADD COLUMN has_password boolean GENERATED ALWAYS AS (password_hash IS NOT NULL) STORED;
GRANT SELECT (has_password) ON users TO chore_app;

CREATE TABLE identities (
  issuer     text NOT NULL,
  subject    text NOT NULL,
  user_id    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  PRIMARY KEY (issuer, subject),
  UNIQUE (user_id, issuer)      -- one account per provider per person
);

CREATE TABLE oidc_flows (
  state_hash text PRIMARY KEY,
  verifier   text NOT NULL,
  nonce      text NOT NULL,
  user_id    integer REFERENCES users(id) ON DELETE CASCADE, -- set when connecting to a signed-in account
  expires_at bigint NOT NULL
);
