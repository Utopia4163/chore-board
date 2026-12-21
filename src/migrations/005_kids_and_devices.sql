-- Profiles without accounts get links; paired devices; kid mode; PINs.

-- A device session belongs to a profile instead of an account.
ALTER TABLE sessions
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN member_id integer REFERENCES memberships(id) ON DELETE CASCADE,
  ADD COLUMN label text,
  -- Kid mode: a signed-in parent's session acting as this kid until the parent's PIN is given.
  ADD COLUMN acting_member_id integer REFERENCES memberships(id) ON DELETE SET NULL,
  ADD CONSTRAINT session_owner CHECK ((user_id IS NULL) <> (member_id IS NULL)),
  ADD CONSTRAINT session_acting CHECK (acting_member_id IS NULL OR user_id IS NOT NULL);
CREATE INDEX sessions_member ON sessions (member_id);

-- An invite may name an existing profile to attach the new account to.
ALTER TABLE invites ADD COLUMN member_id integer;
ALTER TABLE invites ADD FOREIGN KEY (household_id, member_id)
  REFERENCES memberships (household_id, id) ON DELETE CASCADE;

-- Single-use device pairing links.
CREATE TABLE pairings (
  token_hash   text PRIMARY KEY,
  household_id integer NOT NULL,
  member_id    integer NOT NULL,
  created_by   integer NOT NULL,
  expires_at   bigint NOT NULL,
  FOREIGN KEY (household_id, member_id) REFERENCES memberships (household_id, id) ON DELETE CASCADE,
  FOREIGN KEY (household_id, created_by) REFERENCES memberships (household_id, id) ON DELETE CASCADE
);

-- PINs: a parent's, to leave kid mode; optionally a kid's, to pick their profile.
-- Household queries may see that a PIN exists, never the hash.
CREATE TABLE member_pins (
  member_id    integer PRIMARY KEY,
  household_id integer NOT NULL,
  pin_hash     text NOT NULL,
  FOREIGN KEY (household_id, member_id) REFERENCES memberships (household_id, id) ON DELETE CASCADE
);
ALTER TABLE member_pins ENABLE ROW LEVEL SECURITY;
CREATE POLICY household_isolation ON member_pins FOR SELECT TO chore_app USING (household_id = current_household());
GRANT SELECT (member_id, household_id) ON member_pins TO chore_app;
