-- Folders can be favourites too, like files (files.starred, 005): they show up under "Favoriten".
ALTER TABLE folders ADD COLUMN starred TINYINT(1) NOT NULL DEFAULT 0;
