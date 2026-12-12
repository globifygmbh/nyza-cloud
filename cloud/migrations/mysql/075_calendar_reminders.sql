-- Free reminder per event: minutes before the start (negative = after it, e.g. 9:00 on an
-- all-day event). NULL = none. Timed events keep the old 15 minutes, all-day ones had none.
ALTER TABLE calendar_events ADD COLUMN remind_min INT NULL DEFAULT 15;
UPDATE calendar_events SET remind_min = NULL WHERE all_day = 1 OR type = 'absence';
