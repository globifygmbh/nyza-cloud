-- Per-share-link option: show each file's name under its picture on the public page (galleries hide names by default).
ALTER TABLE share_links ADD COLUMN show_names TINYINT(1) NOT NULL DEFAULT 0;
