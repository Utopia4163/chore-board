-- Invite-only household creation, and the operator's power to suspend a household.
ALTER TABLE households ADD COLUMN suspended_at bigint;

-- Single-use links the operator hands out. Only a hash of the token is kept.
-- Reached only by the connecting role (no grant to chore_app), like invites.
CREATE TABLE household_links (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash        text NOT NULL UNIQUE,
  note              text,
  created_by        integer REFERENCES users(id) ON DELETE SET NULL,
  created_at        bigint NOT NULL,
  expires_at        bigint NOT NULL,
  used_at           bigint,
  used_household_id integer REFERENCES households(id) ON DELETE SET NULL
);
