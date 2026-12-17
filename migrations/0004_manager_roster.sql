-- migrations/0004_manager_roster.sql
-- Canonical manager roster, uploaded standalone and infrequently. Each upload
-- fully replaces this table's contents (delete-all + reinsert) — it represents
-- "who is a manager right now," not a log to merge into, so no UNIQUE
-- constraint on email is needed to protect an upsert-by-email path that
-- doesn't exist.
CREATE TABLE manager_roster (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  department TEXT
);
