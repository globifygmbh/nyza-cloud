-- Passkeys (WebAuthn): sign in with Face ID / Touch ID / a security key instead of the password.
CREATE TABLE IF NOT EXISTS passkeys (
    id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id       BIGINT UNSIGNED NOT NULL,
    name          VARCHAR(80)     NOT NULL,
    credential_id VARCHAR(255)    NOT NULL,
    public_key    TEXT            NOT NULL,
    alg           INT             NOT NULL,
    sign_count    INT UNSIGNED    NOT NULL DEFAULT 0,
    created_at    TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at  TIMESTAMP       NULL DEFAULT NULL,
    UNIQUE KEY ux_passkey_cred (credential_id),
    KEY ix_passkey_user (user_id),
    CONSTRAINT fk_passkey_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_unicode_ci;
