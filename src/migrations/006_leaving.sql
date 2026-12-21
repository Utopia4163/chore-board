-- A removed member keeps their row, because jobs, the ledger and habits point at it.
-- They are hidden everywhere and can no longer sign in.
ALTER TABLE memberships ADD COLUMN removed_at bigint;
