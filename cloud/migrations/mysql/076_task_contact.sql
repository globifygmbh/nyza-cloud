-- Tasks can belong to a customer (Kunden-Detailseite shows them).
ALTER TABLE tasks ADD COLUMN contact_id BIGINT UNSIGNED NULL DEFAULT NULL;
ALTER TABLE tasks ADD CONSTRAINT fk_tasks_contact FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE SET NULL;
