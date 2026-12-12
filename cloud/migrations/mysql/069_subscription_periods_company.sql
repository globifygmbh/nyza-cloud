-- Periods created after 034 never got a company_id, so marking them paid,
-- listing them and linking their invoice silently matched nothing. Backfill
-- from their Abo (the code now sets it on insert).
UPDATE subscription_periods p JOIN subscriptions s ON s.id = p.subscription_id SET p.company_id = s.company_id WHERE p.company_id IS NULL;
