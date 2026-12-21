-- Households, people and everything they own.
--
-- Isolation has two layers: every query in the data-access layer filters on
-- household_id, and row-level security enforces the same for the chore_app role
-- that household transactions switch to. Composite foreign keys stop a row in
-- one household from pointing at a row in another.

DO $$ BEGIN
  CREATE ROLE chore_app NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
GRANT chore_app TO CURRENT_USER;

CREATE TABLE households (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL,
  created_at bigint NOT NULL
);

-- Identity, separate from membership.
CREATE TABLE users (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email      text NOT NULL UNIQUE,
  created_at bigint NOT NULL
);

-- A person in a household. user_id is NULL for someone with no account.
CREATE TABLE memberships (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  household_id integer NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id      integer UNIQUE REFERENCES users(id) ON DELETE SET NULL, -- one household per account
  name         text NOT NULL,
  avatar       text NOT NULL DEFAULT '🙂',
  role         text NOT NULL DEFAULT 'kid' CHECK (role IN ('parent','kid')),
  is_owner     boolean NOT NULL DEFAULT false CHECK (NOT is_owner OR role = 'parent'),
  created_at   bigint NOT NULL,
  UNIQUE (household_id, id)
);
CREATE UNIQUE INDEX memberships_one_owner ON memberships (household_id) WHERE is_owner;

CREATE TABLE chores (
  id                      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  household_id            integer NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  title                   text NOT NULL,
  description             text NOT NULL DEFAULT '',
  reward_type             text NOT NULL CHECK (reward_type IN ('money','points')),
  reward_amount           integer NOT NULL, -- cents for money, whole points otherwise
  needs_supervision       smallint NOT NULL DEFAULT 0,
  proof_required          smallint NOT NULL DEFAULT 0,
  checklist               text,             -- JSON: [{"t":"step","d":0|1}]
  status                  text NOT NULL DEFAULT 'open'
                          CHECK (status IN ('open','claimed','done','approved')),
  created_by              integer NOT NULL,
  claimed_by              integer,
  claimed_at              bigint,
  done_at                 bigint,
  approved_at             bigint,
  review_note             text,
  share_token             text UNIQUE,      -- NULL until first shared
  limit_hours             double precision, -- relative time limit, or
  due_at                  bigint,           -- hard stop
  self_reported           smallint NOT NULL DEFAULT 0,
  requested_reward_type   text CHECK (requested_reward_type IN ('money','points')),
  requested_reward_amount integer,
  reward_request_note     text,
  note                    text,
  note_by                 integer,
  note_at                 bigint,
  created_at              bigint NOT NULL,
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, created_by) REFERENCES memberships (household_id, id),
  FOREIGN KEY (household_id, claimed_by) REFERENCES memberships (household_id, id),
  FOREIGN KEY (household_id, note_by)    REFERENCES memberships (household_id, id)
);
CREATE INDEX chores_by_status ON chores (household_id, status, created_at DESC);

-- role 'post' = attached to the posting; 'proof' = proof of work, never public.
CREATE TABLE chore_media (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  household_id integer NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  chore_id     integer NOT NULL,
  role         text NOT NULL DEFAULT 'post' CHECK (role IN ('post','proof')),
  kind         text NOT NULL CHECK (kind IN ('image','video')),
  mime         text NOT NULL,
  filename     text NOT NULL,
  size         integer NOT NULL,
  created_at   bigint NOT NULL,
  FOREIGN KEY (household_id, chore_id) REFERENCES chores (household_id, id) ON DELETE CASCADE
);
CREATE INDEX chore_media_by_chore ON chore_media (household_id, chore_id);

-- Every credit and debit. Balances are always summed from here.
CREATE TABLE ledger (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  household_id integer NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  member_id    integer NOT NULL,
  chore_id     integer,
  kind         text NOT NULL CHECK (kind IN ('money','points')),
  amount       integer NOT NULL,
  note         text NOT NULL DEFAULT '',
  created_at   bigint NOT NULL,
  FOREIGN KEY (household_id, member_id) REFERENCES memberships (household_id, id),
  FOREIGN KEY (household_id, chore_id)  REFERENCES chores (household_id, id)
);
CREATE INDEX ledger_by_member ON ledger (household_id, member_id, created_at DESC);

CREATE TABLE redemptions (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  household_id  integer NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  member_id     integer NOT NULL,
  points        integer NOT NULL,
  wish          text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  decided_by    integer,
  decided_at    bigint,
  decision_note text,
  created_at    bigint NOT NULL,
  FOREIGN KEY (household_id, member_id)  REFERENCES memberships (household_id, id),
  FOREIGN KEY (household_id, decided_by) REFERENCES memberships (household_id, id)
);
CREATE INDEX redemptions_by_status ON redemptions (household_id, status, created_at DESC);

-- Daily habit streaks. Dates are local YYYY-MM-DD strings.
CREATE TABLE habits (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  household_id  integer NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  title         text NOT NULL,
  member_id     integer NOT NULL,
  target_days   integer NOT NULL,
  reward_points integer NOT NULL,
  streak_count  integer NOT NULL DEFAULT 0,
  last_checkin  text,
  state         text NOT NULL DEFAULT 'active' CHECK (state IN ('active','pending')),
  missed_days   integer,
  voided_on     text,
  best_streak   integer NOT NULL DEFAULT 0,
  completions   integer NOT NULL DEFAULT 0,
  created_by    integer NOT NULL,
  decision_note text,
  created_at    bigint NOT NULL,
  FOREIGN KEY (household_id, member_id)  REFERENCES memberships (household_id, id),
  FOREIGN KEY (household_id, created_by) REFERENCES memberships (household_id, id)
);
CREATE INDEX habits_by_member ON habits (household_id, member_id, created_at DESC);

-- Row-level security for the chore_app role. With no household set, it sees nothing.
CREATE FUNCTION current_household() RETURNS integer LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.household_id', true), '')::integer $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['memberships','chores','chore_media','ledger','redemptions','habits'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY household_isolation ON %I TO chore_app
                      USING (household_id = current_household())
                      WITH CHECK (household_id = current_household())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO chore_app', t);
  END LOOP;
END $$;

ALTER TABLE households ENABLE ROW LEVEL SECURITY;
CREATE POLICY household_isolation ON households FOR SELECT TO chore_app USING (id = current_household());
GRANT SELECT ON households TO chore_app;

-- A household sees only the accounts of its own members.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY household_isolation ON users FOR SELECT TO chore_app
  USING (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id));
GRANT SELECT ON users TO chore_app;
