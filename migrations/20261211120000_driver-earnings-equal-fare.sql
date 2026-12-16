-- Fix: driver trip earnings must equal the passenger's fare. The service fee
-- is a separate charge against the driver's service-credit balance, not a
-- deduction from what the driver earned on the trip (Report 44).
--
-- handle_order_completion() has computed
-- `driver_earnings := fare_amount - service_fee_amount` since the baseline
-- schema (the baseline's own comment reads "FIXED: Use NEW.driver_earnings
-- (NET) instead of NEW.fare_amount (GROSS)" -- that "fix" was itself the
-- bug: it conflates the service fee, which is a credit-balance charge, with
-- a reduction of the driver's trip earnings). Every later redefinition of
-- this trigger (20261210051136, then 20261210150000, the current live
-- version) copied that line forward unchanged.
--
-- The one-line fix below changes only `driver_earnings`'s assignment to
-- `fare_amount`. Everything downstream already treats driver_earnings as
-- the value to credit/display, so this alone makes:
--   - drivers.total_earnings accumulate the full fare per trip, not fare
--     minus fee (trailing UPDATE, unchanged).
--   - add_driver_earnings()'s non-cash ledger rows (earnings_transactions)
--     record the full fare, not fare minus fee (unchanged call site).
--   - the driver trip-summary screen's "You earned" (src/features/driver/
--     trip/TripSummaryCard.tsx, via completeOrderTrip()'s
--     .select('...driver_earnings...')) show the same number as "Final
--     fare", matching what the passenger paid.
--
-- deduct_service_credits() for the service fee is untouched and still runs
-- exactly once, independently, against service_credit_balance -- it was
-- already correctly separate from driver_earnings; only the earnings
-- assignment itself was wrong. No duplicate deduction is introduced: this
-- migration does not add, remove, or move any deduct_service_credits() or
-- add_driver_earnings() call, only changes what value driver_earnings holds
-- before those calls run. Fare calculation, service-fee rate, the K10
-- minimum service-credit requirement, recharge handling, and subscription
-- rules are all untouched.
--
-- Full function body copied from the live 20261210150000 definition
-- (confirmed still current), with exactly this one assignment changed.
CREATE OR REPLACE FUNCTION public.handle_order_completion()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_duration_minutes NUMERIC;
  v_breakdown RECORD;
BEGIN
  IF OLD.status = 'in_progress' AND NEW.status = 'completed' THEN
    IF NEW.actual_distance_km IS NULL OR NEW.actual_waiting_minutes IS NULL THEN
      RAISE EXCEPTION 'actual_distance_km and actual_waiting_minutes are required to complete a trip';
    END IF;

    NEW.completed_at := now();
    v_duration_minutes := GREATEST(
      0,
      EXTRACT(EPOCH FROM (NEW.completed_at - NEW.trip_started_at)) / 60
    );

    SELECT * INTO v_breakdown
    FROM public.calculate_fare_breakdown(
      NEW.vehicle_type, NEW.actual_distance_km::numeric, v_duration_minutes,
      NEW.requested_at, NEW.actual_waiting_minutes
    );

    NEW.base_fare := v_breakdown.base_fare;
    NEW.distance_fare_amount := v_breakdown.distance_fare;
    NEW.time_fare_amount := v_breakdown.time_fare;
    NEW.waiting_fare_amount := v_breakdown.waiting_fare;
    NEW.vehicle_multiplier := v_breakdown.vehicle_multiplier;
    NEW.fare_amount := v_breakdown.total;

    -- Calculate the final authoritative service fee. This is charged
    -- against the driver's service-credit balance below, independently of
    -- driver_earnings -- it is never subtracted from what the driver earned.
    NEW.service_fee_amount := round(NEW.fare_amount * (NEW.service_fee_pct / 100), 2);

    -- The driver's trip earnings equal the passenger's fare. The service
    -- fee is a separate operating charge against service credits, not a
    -- reduction of the driver's earnings on the trip.
    NEW.driver_earnings := NEW.fare_amount;

    -- Deduct ONLY the final service fee from the service_credit_balance
    IF NEW.service_fee_amount > 0 THEN
      PERFORM public.deduct_service_credits(NEW.driver_id, NEW.service_fee_amount, NEW.id, 'service_fee');
    END IF;

    -- Handle Driver Earnings ledger based on payment method.
    -- Driver-collected payments (cash) do not get a ledger row: the driver
    -- already holds the cash directly, so there is nothing for the platform
    -- to credit through add_driver_earnings(). Platform-collected payments
    -- (anything that isn't cash -- card, mobile_money, or any other non-cash
    -- method) get one trip_earning row via add_driver_earnings(), which is
    -- idempotent per order on its own (see that function, restored in
    -- migrations/20261210090000).
    IF NEW.payment_method IS NOT NULL AND NEW.payment_method <> 'cash' THEN
      IF NEW.driver_earnings > 0 THEN
        PERFORM public.add_driver_earnings(NEW.driver_id, NEW.driver_earnings, NEW.id, 'trip_earning');
      END IF;
    END IF;

    -- Update statistics. Unconditional for every completion, cash or not:
    -- total_earnings is the driver's lifetime total across all payment
    -- methods (add_driver_earnings() above tracks the platform-mediated
    -- ledger separately and does not touch this column, so there is no
    -- double-counting here).
    UPDATE public.drivers
    SET total_earnings = total_earnings + NEW.driver_earnings,
        total_completed_rides = total_completed_rides + 1
    WHERE id = NEW.driver_id;
  END IF;
  RETURN NEW;
END;
$function$
;
