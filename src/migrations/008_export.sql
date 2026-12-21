-- Owner export reminders, and the owner's right to rename the household (import restores the name).
ALTER TABLE households ADD COLUMN last_export_at bigint;
ALTER TABLE households ADD COLUMN export_snooze_until bigint;
GRANT UPDATE (name, last_export_at, export_snooze_until) ON households TO chore_app;
