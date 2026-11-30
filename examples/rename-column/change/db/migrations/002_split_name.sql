-- Rename the column to match the new profile screen, and record each order's currency.
ALTER TABLE customers RENAME COLUMN full_name TO display_name;
ALTER TABLE orders ADD COLUMN currency text NOT NULL DEFAULT 'USD';
