-- Own name + logos per Kontogruppe for what clients see (share mails, share page) and the app header.
-- brand_logo = for light backgrounds, brand_logo_dark = for dark backgrounds. Empty = installation brand.
ALTER TABLE workspaces ADD COLUMN brand_name VARCHAR(120) NULL;
ALTER TABLE workspaces ADD COLUMN brand_logo VARCHAR(255) NULL;
ALTER TABLE workspaces ADD COLUMN brand_logo_dark VARCHAR(255) NULL;
-- square icon: replaces the "N" in the app's side rail and becomes the iPhone home-screen icon
ALTER TABLE workspaces ADD COLUMN brand_icon VARCHAR(255) NULL;
