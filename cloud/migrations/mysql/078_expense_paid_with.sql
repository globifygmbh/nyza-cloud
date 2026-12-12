-- How an expense was paid (optional): bank, card, cash, private (laid out privately → to be refunded).
ALTER TABLE expenses ADD COLUMN paid_with VARCHAR(12) NULL DEFAULT NULL;
