-- Abos with an end, e.g. installments: stop after N invoices or after a date.
ALTER TABLE subscriptions ADD COLUMN max_periods INT NULL DEFAULT NULL;
ALTER TABLE subscriptions ADD COLUMN end_date DATE NULL DEFAULT NULL;
