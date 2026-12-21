-- Chore Board schema. Applied idempotently at boot (see db.js).

CREATE TABLE IF NOT EXISTS members (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  avatar     TEXT NOT NULL DEFAULT '🙂',
  role       TEXT NOT NULL DEFAULT 'kid' CHECK (role IN ('parent','kid')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chores (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  reward_type       TEXT NOT NULL CHECK (reward_type IN ('money','points')),
  -- cents when reward_type='money', whole points when 'points'
  reward_amount     INTEGER NOT NULL,
  needs_supervision INTEGER NOT NULL DEFAULT 0,
  -- 1 = the kid must attach photo/video proof before marking the job done
  proof_required    INTEGER NOT NULL DEFAULT 0,
  -- Optional steps the parent defines when posting; the claimer ticks them all
  -- off before the job can be marked done. JSON: [{"t":"step text","d":0|1}]
  checklist         TEXT,
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','claimed','done','approved')),
  created_by        INTEGER NOT NULL REFERENCES members(id),
  claimed_by        INTEGER REFERENCES members(id),
  claimed_at        INTEGER,
  done_at           INTEGER,
  approved_at       INTEGER,
  review_note       TEXT,
  -- Unguessable capability token minted on first Share; NULL = never shared,
  -- so the chore (and its media) has no public URL at all. The unique index
  -- lives in db.js, after the ALTER-migration for pre-existing databases.
  share_token       TEXT,
  -- Optional time limit, at most one of the two. limit_hours = relative
  -- ("finish within N hours of starting", clock runs from claimed_at);
  -- due_at = hard stop (epoch ms). Both NULL = no time pressure at all.
  limit_hours       REAL,
  due_at            INTEGER,
  -- 1 = a kid logged this themselves ("I did this on my own") rather than a
  -- parent posting it; starts straight at status='done', claimed by them.
  self_reported     INTEGER NOT NULL DEFAULT 0,
  -- Optional "ask for more" filed at Done time — kept separate from
  -- reward_type/reward_amount so the parent still sees the ORIGINAL posted
  -- reward alongside the ask. Cleared once approved.
  requested_reward_type   TEXT CHECK (requested_reward_type IN ('money','points')),
  requested_reward_amount INTEGER,
  reward_request_note     TEXT,
  -- One evolving "latest note" written by Claim/Done/Unclaim/Extend/Approve —
  -- a running conversational aside, not a permanent audit log (the ledger is
  -- the audit log for money/points). Distinct from review_note (Send-back's
  -- specific "why it bounced" field, unchanged).
  note              TEXT,
  note_by           INTEGER REFERENCES members(id),
  note_at           INTEGER,
  created_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chores_status ON chores(status, created_at DESC);

-- Photo / short-video attachments. Files live in DATA_DIR/media; rows only
-- hold metadata. Max 4 per chore per role (enforced in the routes).
-- role 'post'  = attached by the parent on the job posting (public on share)
-- role 'proof' = attached by the claimer as proof of work (family-only, NEVER
--                served on the public share page)
CREATE TABLE IF NOT EXISTS chore_media (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chore_id   INTEGER NOT NULL REFERENCES chores(id),
  role       TEXT NOT NULL DEFAULT 'post' CHECK (role IN ('post','proof')),
  kind       TEXT NOT NULL CHECK (kind IN ('image','video')),
  mime       TEXT NOT NULL,
  filename   TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chore_media_chore ON chore_media(chore_id);

-- Every credit/debit. Positive = earned, negative = payout (money) / redemption (points).
CREATE TABLE IF NOT EXISTS ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id  INTEGER NOT NULL REFERENCES members(id),
  chore_id   INTEGER REFERENCES chores(id),
  kind       TEXT NOT NULL CHECK (kind IN ('money','points')),
  amount     INTEGER NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_member ON ledger(member_id, created_at DESC);

CREATE TABLE IF NOT EXISTS redemptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id  INTEGER NOT NULL REFERENCES members(id),
  points     INTEGER NOT NULL,
  wish       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending','approved','declined')),
  decided_by INTEGER REFERENCES members(id),
  decided_at INTEGER,
  -- Parent's optional note when granting/declining.
  decision_note TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_redemptions_status ON redemptions(status, created_at DESC);

-- Habit streaks — separate from jobs. A parent assigns a daily habit to one
-- member with a target run length; completing target_days check-ins IN A ROW
-- credits reward_points to the ledger and a new cycle starts. Dates are local
-- YYYY-MM-DD strings (APP_TIMEZONE env). Miss handling is computed lazily:
-- 1-2 missed days → the kid asks a parent for forgiveness (state='pending';
-- forgive resumes the streak, deny resets it to 0); 3+ missed days → the
-- streak voids automatically (reset to 0, voided_on notes the loss).
CREATE TABLE IF NOT EXISTS habits (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  member_id     INTEGER NOT NULL REFERENCES members(id),
  target_days   INTEGER NOT NULL,
  reward_points INTEGER NOT NULL,
  streak_count  INTEGER NOT NULL DEFAULT 0,
  last_checkin  TEXT,
  state         TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','pending')),
  missed_days   INTEGER,
  voided_on     TEXT,
  best_streak   INTEGER NOT NULL DEFAULT 0,
  completions   INTEGER NOT NULL DEFAULT 0,
  created_by    INTEGER NOT NULL REFERENCES members(id),
  -- Parent's optional note when forgiving/denying a forgiveness request.
  decision_note TEXT,
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_habits_member ON habits(member_id, created_at DESC);
