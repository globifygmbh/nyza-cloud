-- Offers accepted online: optional items the customer ticks, and how the customer pays after accepting.
ALTER TABLE document_items ADD COLUMN optional TINYINT(1) NOT NULL DEFAULT 0;
-- NULL = no automatic invoice; 'prepay' = full invoice, 'deposit' = deposit_pct % invoice, 'after' = invoice after the work.
ALTER TABLE documents ADD COLUMN pay_mode VARCHAR(10) NULL DEFAULT NULL;
ALTER TABLE documents ADD COLUMN deposit_pct DECIMAL(5,2) NULL DEFAULT NULL;
