-- A household link can be made for one e-mail address. A single sign-on flow
-- remembers the link or invite it started from, so uninvited people get no account.
ALTER TABLE household_links ADD COLUMN email text;
ALTER TABLE oidc_flows ADD COLUMN permit_hash text;
