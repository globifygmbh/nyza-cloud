-- "Zuletzt aktiv" in der Benutzerverwaltung: bumped by the auth middleware at
-- most every 5 minutes, so admins see who still uses the cloud (logins alone
-- don't say much — a session token lasts for weeks).
ALTER TABLE users ADD COLUMN last_seen_at TIMESTAMP NULL;
