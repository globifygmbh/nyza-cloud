-- Content plan approval: a deadline per month link, the customer's e-mail for the link and reminders,
-- and media versions (a new upload after "please change" is version 2 and asks for approval again).
ALTER TABLE cp_shares ADD COLUMN due_date DATE NULL DEFAULT NULL;
ALTER TABLE cp_shares ADD COLUMN notify_email VARCHAR(190) NULL DEFAULT NULL;
ALTER TABLE cp_shares ADD COLUMN reminded_count TINYINT NOT NULL DEFAULT 0;
ALTER TABLE cp_shares ADD COLUMN reminded_at DATE NULL DEFAULT NULL;
ALTER TABLE cp_media ADD COLUMN version INT NOT NULL DEFAULT 1;
