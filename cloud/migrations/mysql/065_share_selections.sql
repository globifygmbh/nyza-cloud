-- Client picks ("Bildauswahl") on gallery share links: the owner switches it
-- on per link (optionally with a max count); each visitor's hearts are kept
-- under a random key their browser holds, until they submit with their name.
ALTER TABLE share_links ADD COLUMN selection TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN selection_max INT NULL;

CREATE TABLE IF NOT EXISTS share_selections (
    id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    share_id      BIGINT UNSIGNED NOT NULL,
    visitor_key   VARCHAR(64)     NOT NULL,
    name          VARCHAR(120)    NULL,
    email         VARCHAR(190)    NULL,
    note          TEXT            NULL,
    file_ids      MEDIUMTEXT      NOT NULL,
    submitted_at  TIMESTAMP       NULL,
    created_at    TIMESTAMP       DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP       DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY ux_share_selections_visitor (share_id, visitor_key),
    CONSTRAINT fk_share_selections_share FOREIGN KEY (share_id) REFERENCES share_links(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_unicode_ci;
