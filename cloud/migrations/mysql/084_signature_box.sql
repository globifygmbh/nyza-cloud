-- Signing any PDF in place: where the signature goes (page + box, 0..1 from the top left of the page),
-- and the mail / reminder state of a request.
ALTER TABLE signature_requests ADD COLUMN box_page INT NULL DEFAULT NULL;
ALTER TABLE signature_requests ADD COLUMN box_x DECIMAL(6,4) NULL DEFAULT NULL;
ALTER TABLE signature_requests ADD COLUMN box_y DECIMAL(6,4) NULL DEFAULT NULL;
ALTER TABLE signature_requests ADD COLUMN box_w DECIMAL(6,4) NULL DEFAULT NULL;
ALTER TABLE signature_requests ADD COLUMN box_h DECIMAL(6,4) NULL DEFAULT NULL;
ALTER TABLE signature_requests ADD COLUMN mailed_at DATETIME NULL DEFAULT NULL;
ALTER TABLE signature_requests ADD COLUMN reminded_at DATETIME NULL DEFAULT NULL;
ALTER TABLE signature_requests ADD COLUMN remind_count TINYINT NOT NULL DEFAULT 0;
