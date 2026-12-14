-- Who made a folder, so a team member can delete a folder they made in a shared folder (it belongs to the owner).
ALTER TABLE folders ADD COLUMN created_by BIGINT UNSIGNED NULL DEFAULT NULL;
