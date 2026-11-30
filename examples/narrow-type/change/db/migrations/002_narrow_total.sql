-- Totals fit in an integer, so save space.
ALTER TABLE orders ALTER COLUMN total_cents TYPE integer;
