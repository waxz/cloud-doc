-- Which accounts came in through open registration: only those may be deleted automatically.
ALTER TABLE users ADD COLUMN self_signup INTEGER NOT NULL DEFAULT 0;
