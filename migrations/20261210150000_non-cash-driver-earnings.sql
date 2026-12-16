-- Phase 1G: non-cash driver earnings processing (Report 1 §8.4/§8.6; Audit
-- 30 §15.18). Follows report 38 directly.
--
-- ---------------------------------------------------------------------------
-- CORRECTION (see audit_reports/40): this file originally (first version of
-- this migration, written before the correction below) redefined
-- public.add_driver_earnings() from scratch, on the mistaken belief that the
-- function did not exist anywhere in the migration set -- Audit 30 §15.18 and
-- the 051136 fix's own comment both say it was missing, and a grep run
-- earlier that session for its CREATE statement, limited to files up to
-- 051136, found nothing. It was in fact already restored, correctly and more
-- carefully than the version first written here, by
-- migrations/20261210090000_driver-cancellation-reassignment.sql section 10
-- -- a later file that the same grep run (correctly) listed as touching
-- `add_driver_earnings`, but whose content was not opened before concluding
-- the function was missing. That original is idempotent by construction (it
-- locks the driver row, then checks for an existing `trip_earning` row for
-- the same order before inserting, returning the existing balance instead of
-- erroring on a retry) and deliberately does NOT touch `drivers.total_earnings`
-- -- `earnings_transactions`' own running balance is independent of it. This
-- file no longer redefines add_driver_earnings() at all: doing so would have
-- silently replaced a correct, already-shipped function with a different and
-- unnecessary one the moment this migration was applied. Found and fixed
-- during the Task 4 pass (audit_reports/40) specifically because that task's
-- instruction was to verify the real repository/backend state rather than
-- trust an earlier report's description of it.
--
-- One consequence of that mistake also no longer applies: the first version
-- of this file split handle_order_completion()'s trailing
-- `total_earnings += driver_earnings` update into a cash-direct branch and a
-- non-cash-via-add_driver_earnings() branch, to avoid double-counting
-- total_earnings against a hypothetical add_driver_earnings() that updated it
-- itself. The real add_driver_earnings() never updates total_earnings, so
-- there was no double-counting to avoid, and splitting the update would have
-- actively introduced a real bug: non-cash trips would stop incrementing
-- total_earnings at all (the driver's earnings ledger would show the trip,
-- but their wallet balance -- `drivers.total_earnings`, read by
-- src/features/driver/services/wallet.ts -- would not move). The trailing
-- update below is restored to the original, unconditional form (every
-- completion, cash or not, increments total_earnings and
-- total_completed_rides by exactly one each) -- unchanged from
-- 20261210051136.
--
-- ---------------------------------------------------------------------------
-- What this migration actually still needs to fix
-- ---------------------------------------------------------------------------
-- handle_order_completion()'s non-cash check is
-- `payment_method IN ('card', 'airtel_money', 'mtn_money')`. The app's own
-- PaymentMethod type (src/types/index.ts) is 'cash' | 'mobile_money' | 'card'
-- -- confirmed via grep across rideStore.ts, RideOptions.tsx,
-- RidePlannerSheet.tsx, src/features/customer/services/orders.ts and
-- FareReceiptModal.tsx -- the app never writes the literal strings
-- 'airtel_money' or 'mtn_money' to orders.payment_method; those strings only
-- appear in the unrelated customers.preferred_payment_method CHECK
-- constraint. orders.payment_method itself has no CHECK constraint (free
-- text).
--
-- Net effect of the bug: a 'mobile_money' order still completes and its
-- driver_earnings still land in total_earnings (the trailing update is
-- unconditional, independent of this check), but no `earnings_transactions`
-- row is ever written for it, because the IN-list never matches
-- 'mobile_money'. That row is add_driver_earnings()'s only idempotency marker
-- for the order, and the ledger's only record that a non-cash trip happened
-- at all -- silently incomplete financial history, not a missing payment.
-- Fixed below by keying off "not cash" instead of an explicit non-cash enum,
-- which is correct for 'card', 'mobile_money', any legacy
-- 'airtel_money'/'mtn_money' value, or any future non-cash spelling.
--
-- No real payment-provider integration exists anywhere in this codebase for
-- card, Airtel Money or MTN Money (grepped for `stripe`, `PaymentIntent`,
-- `charge`, `airtel.*api`, `mtn.*api`: no matches beyond incidental uses of
-- the word "charge" in fare-calculation comments). This migration only
-- fixes completion-time ledger bookkeeping; it does not add payment
-- collection and does not treat a client-side payment-method selection as
-- proof of payment. `payment_method_enabled()` (migrations/20261210090000,
-- cash-only gate at order creation) is untouched -- enabling non-cash
-- booking is a separate decision outside this migration's scope.
--
-- ---------------------------------------------------------------------------
-- handle_order_completion(): full function redefined (copied from the live
-- 20261210051136 version, which was confirmed to still be the latest
-- definition) with exactly one line changed -- the non-cash condition.
-- Everything else, including the unconditional trailing stats update and the
-- service-fee/deduct_service_credits() call, is byte-for-byte unchanged.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- Duplicate-ledger-entry protection (task: "prevent duplicate ledger
-- entries"). add_driver_earnings() (20261210090000) already guards itself
-- against a duplicate trip_earning row for the same order by locking the
-- driver row and checking before it inserts -- concurrent calls for the same
-- driver serialize on that lock, so there is no TOCTOU window. These indexes
-- are defense in depth on top of that, not a replacement for it: a database-
-- level guarantee that holds even if some future code path ever inserted
-- into these tables directly (today neither anon nor authenticated holds
-- INSERT on either table -- only the owning SECURITY DEFINER functions can
-- write them).
--
-- service_credit_transactions has no equivalent protection today --
-- deduct_service_credits() (unchanged, baseline) has no idempotency check of
-- its own. Adding the same style of guard here closes that gap too, since
-- the task's anti-duplication requirement is not specific to the earnings
-- ledger and leaving a known-identical gap next to the one already closed
-- would be inconsistent.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS earnings_transactions_order_trip_earning_uidx
  ON public.earnings_transactions (order_id)
  WHERE type = 'trip_earning' AND order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS service_credit_transactions_order_service_fee_uidx
  ON public.service_credit_transactions (order_id)
  WHERE type = 'service_fee' AND order_id IS NOT NULL;
