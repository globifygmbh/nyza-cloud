-- Resume an interrupted upload by dropping the same file again: name + size + modified time + hash of the start.
ALTER TABLE upload_sessions ADD COLUMN fingerprint VARCHAR(120) NULL DEFAULT NULL;
