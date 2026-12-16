-- Dispatch timeout cooldown (Audit 66 verification finding).
--
-- PREPARED, NOT YET APPLIED -- 2go_remake is paused as of this writing.
--
-- Why: verifying the 20261213170000 migration (driver_location_max_age()
-- 45s -> 360s) surfaced a real risk. There is NO backend mechanism anywhere
-- in this schema that flips drivers.driver_status to 'offline' on its own --
-- that column only ever changes via the client's explicit setDriverStatus()
-- call (goOnline()/goOffline()) or an admin action. So driver_status =
-- 'online' + a location that hasn't aged out is the ENTIRE signal
-- dispatch_next() has for "this driver can actually be reached right now".
-- A driver whose app crashes, loses network for good, or is force-killed
-- never calls goOffline() -- driver_status stays 'online' indefinitely, and
-- the only thing that currently excludes them from candidacy is
-- location_updated_at aging past driver_location_max_age().
--
-- Widening that window from 45s to 360s (needed for the new 5-minute
-- stationary heartbeat -- see driverStore.ts) directly widens how long such
-- a disconnected driver keeps looking dispatchable, from under a minute to
-- up to six. The dispatch_offers table already offers them, server-side,
-- during that whole window: dispatch_next() picks the nearest fresh-looking
-- candidate, dispatch_sweep() retries every 5s, and a phantom driver who
-- never responds just has their offer time out after dispatch_offer_ttl()
-- (20s) -- but only the CURRENT order's row excludes them from being
-- re-offered the SAME order again (see dispatch_next()'s existing "not
-- already offered this order" clause). Nothing stops the very next new order
-- from picking the same phantom driver as its own top candidate and wasting
-- another full 20s offer cycle, repeatedly, for as long as their stale
-- location still passes the (now six-minute) freshness check.
--
-- The fix is not to shrink the freshness window back down (that would undo
-- the heartbeat savings driverStore.ts's adaptive policy exists for) and not
-- to publish location more often just to prove liveness (that reintroduces
-- the exact write volume Audit 66 removed -- get_my_dispatch_offer_v2(), the
-- offer poll every online driver already calls every 4s, is a pure STABLE
-- read with no write path; turning it into a per-tick write for every idle
-- driver would cost far more than the heartbeat it would replace).
--
-- Instead: bound the DAMAGE a phantom driver can do, independent of how long
-- their location stays "fresh". Generalize the existing per-order exclusion
-- (dispatch_next() already never re-offers the SAME order to a driver who
-- timed out on it) into a short, cross-order cooldown: a driver whose most
-- recent dispatch_offers row timed out unanswered is excluded from being
-- offered ANY order for dispatch_timeout_cooldown() (90s). A driver who is
-- actually online just answers (or the app is in the foreground polling)
-- essentially never hits this; the cost falls only on a driver who already
-- failed to respond to an offer within dispatch_offer_ttl() (20s), which
-- already strongly suggests something is wrong. This reuses an existing
-- column (dispatch_offers.reason = 'timeout', already written by
-- dispatch_next()'s own "time out an overdue offer" step) -- no new column,
-- no new write, no new write path, and no change to dispatch_offer_ttl(),
-- accept_dispatch_offer(), decline_dispatch_offer(), or the per-order
-- exclusion that already exists.
--
-- Net effect: even in the worst case (a disconnected driver whose location
-- sits at the edge of the new 360s freshness window), at most one 20s offer
-- cycle is wasted on them before the 90s cooldown excludes them from every
-- other order too -- not a repeat 20s tax on every single new order for up
-- to six minutes. This does not restore 45s-level detection speed and does
-- not need to: the business-facing risk was never "is the column exactly
-- accurate", it was "how much customer-facing dispatch latency does a
-- phantom driver cost", and that is now bounded tightly regardless of the
-- freshness window's length.
CREATE OR REPLACE FUNCTION public.dispatch_timeout_cooldown()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT interval '90 seconds' $$;

COMMENT ON FUNCTION public.dispatch_timeout_cooldown() IS
  'A driver whose dispatch offer most recently timed out unanswered is not offered ANY order again until this much time has passed (see dispatch_next()). Bounds how much customer-facing dispatch latency one unresponsive/disconnected driver can cost, independent of driver_location_max_age().';

-- Full body copied from the live function (20261210090000_driver-
-- cancellation-reassignment.sql), unchanged except for the one added
-- NOT EXISTS clause below. dispatch_offer_ttl(), the per-order exclusion,
-- the "not on a trip" exclusion, the "not holding another open offer"
-- exclusion, the cancellation exclusion, accept/decline, and the return
-- codes are all identical -- only the candidate pool gets one more filter.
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
BEGIN
  -- Lock the order: serializes dispatch, accept, decline, timeout and cancel.
  SELECT id, status, driver_id, vehicle_type, pickup_lat, pickup_lng, expires_at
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
    AND d.current_lat IS NOT NULL
    AND d.location_updated_at > now() - public.driver_location_max_age()
    AND d.service_credit_balance >= public.get_minimum_service_credit_balance()
    AND d.current_lat BETWEEN v_order.pickup_lat - v_lat_margin AND v_order.pickup_lat + v_lat_margin
    AND d.current_lng BETWEEN v_order.pickup_lng - v_lng_margin AND v_order.pickup_lng + v_lng_margin
    AND public.distance_km(d.current_lat, d.current_lng, v_order.pickup_lat, v_order.pickup_lng) <= v_max_km
    -- not on a trip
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
    -- NEW: not recently unresponsive on ANY order -- see this migration's
    -- header. A driver whose offer timed out unanswered in the last
    -- dispatch_timeout_cooldown() gets a short break from new offers instead
    -- of wasting another dispatch_offer_ttl() cycle immediately.
    AND NOT EXISTS (
      SELECT 1 FROM public.dispatch_offers f
      WHERE f.driver_id = d.id
        AND f.status = 'expired' AND f.reason = 'timeout'
        AND f.responded_at > now() - public.dispatch_timeout_cooldown()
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
$$;

-- CREATE OR REPLACE preserves this function's existing grants -- no
-- permission change, same as every other field in this migration.
