-- Lower the minimum service-credit balance required for dispatch eligibility
-- from K500 to K10 (Audit 42 root cause: a driver with K496.50 was silently
-- excluded from every dispatch_next() candidate search).
--
-- get_minimum_service_credit_balance() is the single source of truth for this
-- threshold. Every consumer reads it rather than hardcoding a number:
--   - handle_order_acceptance() trigger (baseline schema)
--   - dispatch_next() (20261210044646_sequential-driver-dispatch.sql)
--   - the replacement-driver candidate query
--     (20261210090000_driver-cancellation-reassignment.sql)
--   - accept_dispatch_offer() only indirectly, via the trigger above
-- so changing the function here is sufficient to apply K10 everywhere; no
-- other file hardcodes 500.
--
-- Not touched: recharge amounts, service-fee/deduction calculations, driver
-- earnings, subscription rules, sequential dispatch ordering, offer expiry,
-- search duration, GPS freshness, or pickup radius.

CREATE OR REPLACE FUNCTION public.get_minimum_service_credit_balance() RETURNS numeric
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT 10.00::numeric;
$$;
