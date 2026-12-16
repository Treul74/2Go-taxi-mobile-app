-- Global one-active-order-per-driver commitment, across Taxi and Delivery.
-- A driver eligible for both services must never hold two active jobs
-- (status IN ('accepted','in_progress')) at once, regardless of order_type.
--
-- Pre-migration check (run read-only, before applying this file):
--   SELECT driver_id, count(*), array_agg(id), array_agg(status), array_agg(order_type)
--   FROM public.orders
--   WHERE status IN ('accepted','in_progress') AND driver_id IS NOT NULL
--   GROUP BY driver_id HAVING count(*) > 1;
-- Result at time of writing (live 2Go_taxi, 14-12-2026): 0 rows. See
-- audit_reports/83_global-driver-commitment-backend.md. If this ever
-- returns rows, STOP — resolve the duplicate commitments manually before
-- applying Section 2 below; do not let a migration silently fix live data.

-- ---------------------------------------------------------------------
-- 1. Service preference: driver opt-in for Delivery dispatch.
--    No existing driver field covers this (inspected: account_status,
--    driver_status, vehicle_type and 36 other columns -- none is a
--    per-service toggle). Minimal new field, as instructed.
--    Default false: no existing driver is auto-enabled for Delivery.
-- ---------------------------------------------------------------------
ALTER TABLE public.drivers
  ADD COLUMN IF NOT EXISTS delivery_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.drivers.delivery_enabled IS
  'Driver opt-in for Delivery dispatch offers. Taxi eligibility (vehicle_type match) is unaffected by this flag either way. Toggling it only changes which future orders dispatch_next() offers this driver -- it never touches, cancels or ends an order the driver already holds.';

-- ---------------------------------------------------------------------
-- 2. Database-level safeguard: at most one order per driver may be
--    'accepted' or 'in_progress' at the same time, across order_type.
--    This is independent of and backs up the application-level checks
--    in dispatch_next() and accept_dispatch_offer_core() below -- even a
--    future bug or a direct SQL write cannot create a second active
--    commitment for the same driver.
-- ---------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_active_order_per_driver
  ON public.orders (driver_id)
  WHERE driver_id IS NOT NULL AND status IN ('accepted', 'in_progress');

-- ---------------------------------------------------------------------
-- 3. dispatch_next(): add the delivery_enabled gate for Delivery orders.
--    Everything else is unchanged, including the two EXISTS exclusions
--    that are already order_type-agnostic ("not on a trip" / "no open
--    offer" already span both Taxi and Delivery, so they needed no
--    change) and the existing vehicle_type match, offer TTL and
--    sequential (one-offer-at-a-time, SKIP LOCKED) dispatch.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dispatch_next(p_order_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_order record;
  v_candidate record;
  v_max_km numeric := public.dispatch_max_pickup_km();
  v_lat_margin double precision;
  v_lng_margin double precision;
  v_attempt integer;
BEGIN
  -- Lock the order: serializes dispatch, accept, decline, timeout and cancel.
  SELECT id, status, driver_id, vehicle_type, order_type, pickup_lat, pickup_lng, expires_at
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_order.status <> 'pending' OR v_order.driver_id IS NOT NULL THEN
    UPDATE public.dispatch_offers
    SET status = 'cancelled', responded_at = now(), reason = 'order_' || v_order.status
    WHERE order_id = p_order_id AND status = 'offered';
    RETURN 'NOT_PENDING';
  END IF;

  -- Time out an overdue offer.
  UPDATE public.dispatch_offers
  SET status = 'expired', responded_at = now(), reason = 'timeout'
  WHERE order_id = p_order_id AND status = 'offered' AND expires_at <= now();

  IF EXISTS (
    SELECT 1 FROM public.dispatch_offers WHERE order_id = p_order_id AND status = 'offered'
  ) THEN
    RETURN 'OFFER_OPEN';
  END IF;

  -- Search window over: tell the customer no driver was found.
  IF v_order.expires_at <= now() THEN
    UPDATE public.orders
    SET status = 'expired', expired_reason = 'no_drivers_available'
    WHERE id = p_order_id;
    RETURN 'NO_DRIVERS';
  END IF;

  IF v_order.pickup_lat IS NULL OR v_order.pickup_lng IS NULL THEN
    RETURN 'NO_PICKUP';
  END IF;

  -- Bounding box first (index-friendly), exact distance second.
  v_lat_margin := v_max_km / 111.0;
  v_lng_margin := v_max_km / (111.0 * greatest(cos(radians(v_order.pickup_lat)), 0.01));

  SELECT d.id,
         public.distance_km(d.current_lat, d.current_lng, v_order.pickup_lat, v_order.pickup_lng) AS km
  INTO v_candidate
  FROM public.drivers d
  WHERE d.account_status = 'approved'
    AND d.driver_status = 'online'
    AND d.vehicle_type = v_order.vehicle_type
    -- Delivery dispatch requires the driver's opt-in; Taxi is untouched.
    AND (v_order.order_type <> 'delivery' OR d.delivery_enabled)
    AND d.current_lat IS NOT NULL
    AND d.location_updated_at > now() - public.driver_location_max_age()
    AND d.service_credit_balance >= public.get_minimum_service_credit_balance()
    AND d.current_lat BETWEEN v_order.pickup_lat - v_lat_margin AND v_order.pickup_lat + v_lat_margin
    AND d.current_lng BETWEEN v_order.pickup_lng - v_lng_margin AND v_order.pickup_lng + v_lng_margin
    AND public.distance_km(d.current_lat, d.current_lng, v_order.pickup_lat, v_order.pickup_lng) <= v_max_km
    -- not on a trip (already order_type-agnostic: blocks Taxi<->Delivery too)
    AND NOT EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.driver_id = d.id AND o.status IN ('accepted', 'in_progress')
    )
    -- not holding another open offer
    AND NOT EXISTS (
      SELECT 1 FROM public.dispatch_offers f WHERE f.driver_id = d.id AND f.status = 'offered'
    )
    -- not already offered this order (declined, timed out, released, cancelled)
    AND NOT EXISTS (
      SELECT 1 FROM public.dispatch_offers f WHERE f.driver_id = d.id AND f.order_id = p_order_id
    )
    -- never the driver who cancelled this order
    AND NOT EXISTS (
      SELECT 1 FROM public.order_driver_cancellations c
      WHERE c.driver_id = d.id AND c.order_id = p_order_id
    )
  ORDER BY km, d.location_updated_at DESC
  LIMIT 1
  -- Two orders dispatching at once never pick the same driver.
  FOR UPDATE OF d SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN 'NO_CANDIDATE';
  END IF;

  SELECT coalesce(max(attempt_no), 0) + 1 INTO v_attempt
  FROM public.dispatch_offers WHERE order_id = p_order_id;

  BEGIN
    INSERT INTO public.dispatch_offers (order_id, driver_id, attempt_no, pickup_distance_km, expires_at)
    VALUES (p_order_id, v_candidate.id, v_attempt, round(v_candidate.km::numeric, 3),
            now() + public.dispatch_offer_ttl());
  EXCEPTION WHEN unique_violation THEN
    RETURN 'CONFLICT';
  END;

  RETURN 'OFFERED';
END;
$function$;

-- ---------------------------------------------------------------------
-- 4. accept_dispatch_offer_core(): lock the driver row for the rest of
--    the transaction (order, then driver, then offer -- same relative
--    order dispatch_next already uses for order vs. driver), and recheck
--    delivery_enabled at acceptance time too, in case it changed between
--    offer and accept. The driver lock makes the existing cross-type
--    active-commitment recheck atomic against any concurrent acceptance
--    or availability change for the same driver; Section 2's unique
--    index is the hard backstop if this check is ever bypassed.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.accept_dispatch_offer_core(p_driver_id uuid, p_offer_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_order_id uuid;
  v_order record;
  v_offer record;
  v_insufficient_credit boolean := false;
BEGIN
  IF p_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  SELECT order_id INTO v_order_id
  FROM public.dispatch_offers
  WHERE id = p_offer_id AND driver_id = p_driver_id;
  IF NOT FOUND THEN
    RETURN 'NOT_YOUR_OFFER';
  END IF;

  -- Lock order, then driver, then offer. The driver lock is new: it
  -- serializes this acceptance against any other transaction trying to
  -- accept for, or change availability of, the same driver.
  SELECT status, driver_id, order_type INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  PERFORM 1 FROM public.drivers WHERE id = p_driver_id FOR UPDATE;
  SELECT status, expires_at INTO v_offer FROM public.dispatch_offers WHERE id = p_offer_id FOR UPDATE;

  IF v_order.status = 'cancelled' THEN
    RETURN 'ORDER_CANCELLED';
  END IF;
  IF v_order.status <> 'pending' OR v_order.driver_id IS NOT NULL THEN
    RETURN 'ORDER_UNAVAILABLE';
  END IF;

  IF v_offer.status <> 'offered' OR v_offer.expires_at <= now() THEN
    IF v_offer.status = 'offered' THEN
      PERFORM public.dispatch_next(v_order_id);  -- times it out and moves on
    END IF;
    RETURN 'OFFER_EXPIRED';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.drivers d
    WHERE d.id = p_driver_id AND d.account_status = 'approved' AND d.driver_status = 'online'
      AND (v_order.order_type <> 'delivery' OR d.delivery_enabled)
  ) OR EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.driver_id = p_driver_id AND o.status IN ('accepted', 'in_progress')
  ) THEN
    UPDATE public.dispatch_offers
    SET status = 'cancelled', responded_at = now(), reason = 'driver_not_eligible'
    WHERE id = p_offer_id;
    PERFORM public.dispatch_next(v_order_id);
    RETURN 'NOT_ELIGIBLE';
  END IF;

  BEGIN
    -- handle_order_acceptance (unchanged) still runs here: credit minimum,
    -- active vehicle class, fee stamping. A replacement driver's acceptance
    -- clears the previous driver's cancellation fields (history stays in
    -- order_driver_cancellations).
    UPDATE public.orders
    SET status = 'accepted', driver_id = p_driver_id, accepted_at = now(),
        cancelled_by = NULL, cancellation_reason = NULL, cancelled_at = NULL
    WHERE id = v_order_id;
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'Insufficient service credits%' THEN
      v_insufficient_credit := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF v_insufficient_credit THEN
    UPDATE public.dispatch_offers
    SET status = 'declined', responded_at = now(), reason = 'insufficient_credit'
    WHERE id = p_offer_id;
    PERFORM public.dispatch_next(v_order_id);
    RETURN 'INSUFFICIENT_CREDIT';
  END IF;

  UPDATE public.dispatch_offers
  SET status = 'accepted', responded_at = now(), reason = NULL
  WHERE id = p_offer_id;

  RETURN 'OK';
END;
$function$;

-- ---------------------------------------------------------------------
-- Verification queries (run after applying)
-- ---------------------------------------------------------------------

-- V1: new column, correct type/default.
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_name = 'drivers' AND column_name = 'delivery_enabled';

-- V2: unique index exists with the expected partial predicate.
SELECT indexname, indexdef
FROM pg_indexes
WHERE tablename = 'orders' AND indexname = 'orders_one_active_order_per_driver';

-- V3: still zero drivers with more than one active commitment.
SELECT driver_id, count(*)
FROM public.orders
WHERE status IN ('accepted', 'in_progress') AND driver_id IS NOT NULL
GROUP BY driver_id HAVING count(*) > 1;

-- V4: dispatch_next() carries the delivery_enabled gate.
SELECT pg_get_functiondef(oid) LIKE '%d.delivery_enabled%' AS delivery_gate_present
FROM pg_proc WHERE proname = 'dispatch_next' AND pronamespace = 'public'::regnamespace;

-- V5: accept_dispatch_offer_core() locks the driver row and rechecks delivery_enabled.
SELECT
  pg_get_functiondef(oid) LIKE '%FROM public.drivers WHERE id = p_driver_id FOR UPDATE%' AS driver_lock_present,
  pg_get_functiondef(oid) LIKE '%d.delivery_enabled%' AS delivery_recheck_present
FROM pg_proc WHERE proname = 'accept_dispatch_offer_core' AND pronamespace = 'public'::regnamespace;

-- V6: accept_dispatch_offer() and dispatch_next()'s own grants are unchanged
-- (CREATE OR REPLACE on a same-signature function never touches grants).
SELECT
  has_function_privilege('authenticated', 'public.accept_dispatch_offer(uuid)', 'EXECUTE') AS auth_can_accept,
  has_function_privilege('anon', 'public.accept_dispatch_offer(uuid)', 'EXECUTE') AS anon_can_accept;
