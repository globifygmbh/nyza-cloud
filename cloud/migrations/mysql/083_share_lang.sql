-- Share links and client portals can be in English (page + mails); NULL = German, the default.
ALTER TABLE share_links ADD COLUMN lang VARCHAR(2) NULL DEFAULT NULL;
ALTER TABLE portals ADD COLUMN lang VARCHAR(2) NULL DEFAULT NULL;
