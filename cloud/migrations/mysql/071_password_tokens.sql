-- One-time links for "Passwort vergessen" and account invitations (the person
-- sets their own password). Only a hash of the token is stored.
CREATE TABLE IF NOT EXISTS password_tokens (
    id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id     BIGINT UNSIGNED NOT NULL,
    token_hash  CHAR(64)        NOT NULL,
    purpose     VARCHAR(10)     NOT NULL DEFAULT 'reset',
    expires_at  DATETIME        NOT NULL,
    used_at     DATETIME        NULL,
    created_at  TIMESTAMP       DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY ux_password_tokens_hash (token_hash),
    KEY ix_password_tokens_user (user_id),
    CONSTRAINT fk_password_tokens_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_unicode_ci;
