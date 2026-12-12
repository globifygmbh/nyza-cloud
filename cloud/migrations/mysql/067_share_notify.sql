-- "Update senden" on a share link: when the client was last mailed and to whom,
-- so the next mail can list only what's new and prefill the recipients.
ALTER TABLE share_links ADD COLUMN notified_at TIMESTAMP NULL;
ALTER TABLE share_links ADD COLUMN notify_emails VARCHAR(1000) NULL;
