-- Abos: create the invoice automatically when a period is due (cron), and
-- optionally mail it to the customer right away.
ALTER TABLE subscriptions ADD COLUMN auto_invoice TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN auto_send TINYINT(1) NOT NULL DEFAULT 0;
