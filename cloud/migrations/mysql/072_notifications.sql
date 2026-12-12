-- Bundled owner mails (cron): share activity, upload-link uploads, client picks,
-- guest comments, expiring links; picks checklist; "überall abmelden"; IP → place cache.
ALTER TABLE share_links ADD COLUMN notify_owner TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE share_links ADD COLUMN events_mailed_id BIGINT UNSIGNED NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN expiry_reminded_at TIMESTAMP NULL;
-- Don't mail the whole history on the first cron run after the update.
UPDATE share_links s SET events_mailed_id = (SELECT COALESCE(MAX(e.id), 0) FROM share_events e WHERE e.share_id = s.id);

ALTER TABLE upload_links ADD COLUMN uploads_mailed_until TIMESTAMP NULL;
UPDATE upload_links SET uploads_mailed_until = NOW();

ALTER TABLE share_selections ADD COLUMN mailed_at TIMESTAMP NULL;
ALTER TABLE share_selections ADD COLUMN done_ids MEDIUMTEXT NULL;

ALTER TABLE comments ADD COLUMN notified_at TIMESTAMP NULL;
UPDATE comments SET notified_at = created_at;

ALTER TABLE users ADD COLUMN tokens_valid_after DATETIME NULL;

CREATE TABLE IF NOT EXISTS ip_geo (
    ip         VARCHAR(64)  NOT NULL PRIMARY KEY,
    place      VARCHAR(160) NULL,
    created_at TIMESTAMP    DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_unicode_ci;
