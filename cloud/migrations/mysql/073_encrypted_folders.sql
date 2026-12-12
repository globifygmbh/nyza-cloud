-- Encrypted folders: contents and names sealed with a key derived from the folder
-- password (see src/Crypt.php). Only the salt and an encrypted check value live here.
ALTER TABLE folders ADD COLUMN encrypted TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE folders ADD COLUMN enc_salt VARCHAR(64) NULL;
ALTER TABLE folders ADD COLUMN enc_check VARCHAR(255) NULL;
ALTER TABLE files ADD COLUMN enc_meta TEXT NULL;
