-- "Any nearby courier" dispatch: bike-first, economy fallback only in the
-- final minute of the search window. Approved product behavior (see
-- audit_reports/106_any-nearby-courier-implementation-design_15-12.md):
--
--   First two minutes of the order's existing 3-minute window: search for
--   an eligible bike driver only. Economy drivers are never candidates yet.
--
--   Final minute (now() >= expires_at - 1 minute): continue searching for a
--   bike driver, but an eligible economy driver becomes a fallback
--   candidate. A bike candidate always outranks an economy candidate, even
--   one that is geographically closer -- economy is only ever selected when
--   zero eligible bike drivers remain for that dispatch attempt.
--
-- This applies ONLY to Delivery orders whose delivery_details.courier_tier
-- is 'any' -- the signal already captured by create_delivery_order() today
-- but never read anywhere until now. It does not apply to, and cannot
-- apply to:
--   - Taxi orders: no delivery_details row exists for them at all, so
--     v_order.order_type <> 'delivery' short-circuits the lookup below.
--   - Explicit Motorbike ('bike') or Car ('car') Delivery selections: their
--     own courier_tier is 'bike'/'car', never 'any', so
--     v_allow_economy_fallback is always false for them -- they keep the
--     exact, single-vehicle-type match this function already had.
--
-- orders.vehicle_type is NOT changed by this migration and 'any' is never
-- written anywhere -- an "Any" order's own vehicle_type stays 'bike', the
-- fare stays whatever calculate_fare_breakdown() already computed for
-- 'bike' at order creation, and driver_earnings stays fare_amount exactly
-- (migration 20261211120000) regardless of which vehicle actually fulfills
-- it. create_delivery_order() and calculate_fare_breakdown() are untouched
-- by this migration.
--
-- Every other guarantee this function already provided is unchanged:
-- FOR UPDATE on the order, offer timeout, search-window expiry, the
-- bounding-box + exact-distance candidate search, approved/online/
-- delivery_enabled/location-freshness/service-credit filters, the four
-- NOT EXISTS exclusions (active trip, already holding an offer, already
-- offered this order, cancelled this order), FOR UPDATE OF d SKIP LOCKED,
-- and the one-open-offer-per-driver/per-order unique indexes on
-- dispatch_offers (untouched, not part of this file). The only thing that
-- changes is which vehicle_type(s) are eligible for one specific case, and
-- in what priority order.
CREATE OR REPLACE FUNCTION public.dispatch_next(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
  v_candidate record;
  v_max_km numeric := public.dispatch_max_pickup_km();
  v_lat_margin double precision;
  v_lng_margin double precision;
  v_attempt integer;
  v_courier_tier text;
  v_allow_economy_fallback boolean := false;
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

  -- "Any nearby courier": economy becomes an eligible fallback vehicle_type
  -- only in the final minute of this order's own search window, and only
  -- when its courier_tier is literally 'any'. Every other order (Taxi, or
  -- an explicit bike/car Delivery selection) leaves v_allow_economy_fallback
  -- false and is completely unaffected below.
  IF v_order.order_type = 'delivery' THEN
    SELECT courier_tier INTO v_courier_tier
    FROM public.delivery_details
    WHERE order_id = p_order_id;

    v_allow_economy_fallback :=
      v_courier_tier = 'any' AND now() >= (v_order.expires_at - interval '1 minute');
  END IF;

  -- Bounding box first (index-friendly), exact distance second.
  v_lat_margin := v_max_km / 111.0;
  v_lng_margin := v_max_km / (111.0 * greatest(cos(radians(v_order.pickup_lat)), 0.01));

  -- vehicle_priority has exactly one row (the order's own vehicle_type) for
  -- every order except an "Any" order inside its fallback window, where it
  -- also offers 'economy' at priority 2. ORDER BY priority, km therefore
  -- always ranks every eligible priority-1 (bike) driver ahead of every
  -- priority-2 (economy) driver, however much closer the economy driver is
  -- -- economy is reached only once zero priority-1 rows survive every
  -- filter below, for this specific dispatch attempt.
  SELECT d.id,
         public.distance_km(d.current_lat, d.current_lng, v_order.pickup_lat, v_order.pickup_lng) AS km
  INTO v_candidate
  FROM public.drivers d
  JOIN (
    SELECT 1 AS priority, v_order.vehicle_type AS vehicle_type
    UNION ALL
    SELECT 2, 'economy' WHERE v_allow_economy_fallback
  ) AS vehicle_priority ON d.vehicle_type = vehicle_priority.vehicle_type
  WHERE d.account_status = 'approved'
    AND d.driver_status = 'online'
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
  ORDER BY vehicle_priority.priority, km, d.location_updated_at DESC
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
$$;

COMMENT ON FUNCTION public.dispatch_next(uuid) IS
  'Offers the next eligible driver for one order (FOR UPDATE, SKIP LOCKED). For a Delivery order with delivery_details.courier_tier = ''any'', searches bike drivers only for the first two minutes of the 3-minute window, then also accepts an economy driver as a strictly lower-priority fallback in the final minute. Every other order (Taxi, or an explicit bike/car Delivery selection) keeps the original exact vehicle_type match.';
