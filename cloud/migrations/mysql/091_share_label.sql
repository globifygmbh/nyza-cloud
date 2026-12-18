-- Several links can point at the same folder or file, each with its own name (who got it) and its own stats.
ALTER TABLE share_links ADD COLUMN label VARCHAR(120) NULL DEFAULT NULL;
