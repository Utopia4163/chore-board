-- Which version of the privacy and terms page each account has accepted.
-- Reached only by the connecting role (no grant to chore_app).
CREATE TABLE privacy_acceptances (
  user_id     integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version     text NOT NULL,
  accepted_at bigint NOT NULL
);
