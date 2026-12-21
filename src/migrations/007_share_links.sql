-- Public share links are a household choice, off until the owner turns them on.
ALTER TABLE households ADD COLUMN share_links boolean NOT NULL DEFAULT false;
GRANT UPDATE (share_links) ON households TO chore_app;
