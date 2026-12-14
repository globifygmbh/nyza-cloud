-- What a team member created inside someone else's folder (a shared one) now belongs to that folder's owner, like
-- everything else in it: the owner can rename, move and delete it, and share links, folder counts and storage see it.
-- The app keeps new items like this from now on. Each pass hands one more level of nesting to the owner above.
-- created_by remembers who uploaded a file, so they can still delete their own uploads there.
ALTER TABLE files ADD COLUMN created_by BIGINT UNSIGNED NULL DEFAULT NULL;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;
UPDATE folders c JOIN folders p ON p.id = c.parent_id SET c.user_id = p.user_id WHERE c.user_id <> p.user_id;

-- Files follow their folder, and their size moves from the uploader's storage to the owner's.
UPDATE files f JOIN folders d ON d.id = f.folder_id SET f.created_by = f.user_id WHERE f.user_id <> d.user_id;
UPDATE users u JOIN (SELECT f.user_id AS uid, SUM(f.size) AS s FROM files f JOIN folders d ON d.id = f.folder_id WHERE f.user_id <> d.user_id GROUP BY f.user_id) x ON x.uid = u.id
SET u.storage_used = GREATEST(0, CAST(u.storage_used AS SIGNED) - x.s);
UPDATE users u JOIN (SELECT d.user_id AS uid, SUM(f.size) AS s FROM files f JOIN folders d ON d.id = f.folder_id WHERE f.user_id <> d.user_id GROUP BY d.user_id) x ON x.uid = u.id
SET u.storage_used = u.storage_used + x.s;
UPDATE files f JOIN folders d ON d.id = f.folder_id SET f.user_id = d.user_id WHERE f.user_id <> d.user_id;
