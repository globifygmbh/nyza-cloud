-- A content plan client can be a contact: its customer portal then lists the shared months.
ALTER TABLE cp_clients ADD COLUMN contact_id BIGINT UNSIGNED NULL DEFAULT NULL;
ALTER TABLE cp_clients ADD KEY ix_cp_clients_contact (contact_id);
