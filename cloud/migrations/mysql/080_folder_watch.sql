-- "Ordner beobachten": new files in the folder (and below) show up in the bell and as push.
CREATE TABLE IF NOT EXISTS folder_watches (
    user_id      BIGINT UNSIGNED NOT NULL,
    folder_id    BIGINT UNSIGNED NOT NULL,
    since        TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
    pushed_until TIMESTAMP       NULL DEFAULT NULL,
    PRIMARY KEY (user_id, folder_id),
    CONSTRAINT fk_fw_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_fw_folder FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_unicode_ci;
