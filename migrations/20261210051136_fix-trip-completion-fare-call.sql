-- Fix: every trip completion failed (Audit 32 §6.1).
--
-- handle_order_completion() called calculate_fare_breakdown() with 4 arguments
-- (vehicle, distance, duration, waiting), but the only version of that
-- function is (vehicle, distance, duration, at_timestamp, waiting DEFAULT 0),
-- so the call failed with "function ... does not exist" and no trip could
-- complete (last completed order: 16-08-2026).
--
-- The ONLY change below is the missing timestamp argument. It passes
-- NEW.requested_at, the same time handle_order_creation_fare() priced the order
-- at, so the night/peak surcharge matches what the customer was quoted and the
-- surcharge_multiplier already stored on the order (completion does not
-- recompute it). Everything else, including the service-fee calculation,
-- deduct_service_credits() and the driver statistics update, is copied
-- unchanged from the live definition.
--
-- Known, not addressed here: non-cash payments still call
-- public.add_driver_earnings(), which does not exist (Audit 30 §15.18).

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

    -- Calculate the final authoritative service fee
    NEW.service_fee_amount := round(NEW.fare_amount * (NEW.service_fee_pct / 100), 2);
    NEW.driver_earnings := NEW.fare_amount - NEW.service_fee_amount;

    -- Deduct ONLY the final service fee from the service_credit_balance
    IF NEW.service_fee_amount > 0 THEN
      PERFORM public.deduct_service_credits(NEW.driver_id, NEW.service_fee_amount, NEW.id, 'service_fee');
    END IF;

    -- Handle Driver Earnings based on payment method
    -- Driver-collected payments (cash) do not increase the platform's earnings balance.
    -- Platform-collected payments (card, airtel_money, mtn_money) must be credited to the driver.
    IF NEW.payment_method IN ('card', 'airtel_money', 'mtn_money') THEN
      IF NEW.driver_earnings > 0 THEN
        PERFORM public.add_driver_earnings(NEW.driver_id, NEW.driver_earnings, NEW.id, 'trip_earning');
      END IF;
    END IF;

    -- Update statistics
    -- FIXED: Use NEW.driver_earnings (NET) instead of NEW.fare_amount (GROSS)
    UPDATE public.drivers
    SET total_earnings = total_earnings + NEW.driver_earnings,
        total_completed_rides = total_completed_rides + 1
    WHERE id = NEW.driver_id;
  END IF;
  RETURN NEW;
END;
$function$
;
