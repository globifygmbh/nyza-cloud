-- Belegzyklus: new invoices/offers start as drafts without a number; the number
-- is assigned on "Fertigstellen" (no gaps from abandoned drafts), after which the
-- document is locked until "Wieder bearbeiten". Existing documents count as final.
ALTER TABLE documents MODIFY number VARCHAR(32) NULL;
ALTER TABLE documents ADD COLUMN status VARCHAR(12) NOT NULL DEFAULT 'final';
ALTER TABLE documents ADD COLUMN finalized_at TIMESTAMP NULL;
UPDATE documents SET finalized_at = created_at WHERE finalized_at IS NULL;
