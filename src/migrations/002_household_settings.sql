-- Currency symbol and time zone, per household. time_zone stays NULL until
-- someone chooses it, and behaves as UTC meanwhile.
ALTER TABLE households
  ADD COLUMN currency  text NOT NULL DEFAULT '$',
  ADD COLUMN time_zone text;

CREATE POLICY household_update ON households FOR UPDATE TO chore_app
  USING (id = current_household()) WITH CHECK (id = current_household());
GRANT UPDATE (currency, time_zone) ON households TO chore_app;
