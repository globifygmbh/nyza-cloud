-- App passwords for Finder/WebDAV: one per device, shown once, revocable; only a SHA-256 of the
-- (high-entropy, random) secret is stored.
CREATE TABLE IF NOT EXISTS app_passwords (
    id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id      BIGINT UNSIGNED NOT NULL,
    name         VARCHAR(80)     NOT NULL,
    secret_hash  CHAR(64)        NOT NULL,
    created_at   TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TIMESTAMP       NULL DEFAULT NULL,
    UNIQUE KEY ux_app_pw_hash (secret_hash),
    KEY ix_app_pw_user (user_id),
    CONSTRAINT fk_app_pw_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_unicode_ci;
