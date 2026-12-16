-- Phase 1B: server-side sequential driver dispatch (Audit 30 §18, Phase 1 plan).
--
-- Replaces broadcast / first-accept-wins with one-driver-at-a-time offers:
--   order created -> offer to the nearest available driver (TTL 20 s)
--   declined / timed out / driver went offline -> next nearest driver
--   nobody left before the order's search window (expires_at, 3 min) ends
--   -> order 'expired'
--
-- Every state change runs in SECURITY DEFINER functions that lock the order row
-- first, so dispatch, accept, decline and timeout are serialized per order.
-- Drivers can no longer browse pending orders or accept them directly.
--
-- Service credits: not changed. Candidates must already hold at least
-- get_minimum_service_credit_balance() (read only), and acceptance still goes
-- through the unchanged handle_order_acceptance trigger, which enforces it.
-- Driver cancellation after acceptance is not part of this migration.

-- ---------------------------------------------------------------------------
-- 1. Settings (single source of truth)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dispatch_offer_ttl()
RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT interval '20 seconds' $$;

CREATE OR REPLACE FUNCTION public.dispatch_max_pickup_km()
RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT 5.0::numeric $$;

-- Great-circle distance in km (the SQL counterpart of src/lib/distance.ts).
CREATE OR REPLACE FUNCTION public.distance_km(
  lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision
)
RETURNS double precision LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
  SELECT 6371 * 2 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2)
    + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)
  ))
$$;

-- ---------------------------------------------------------------------------
-- 2. Offers
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.dispatch_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders (id) ON DELETE CASCADE,
  driver_id uuid NOT NULL REFERENCES public.drivers (id) ON DELETE CASCADE,
  attempt_no integer NOT NULL CHECK (attempt_no > 0),
  status text NOT NULL DEFAULT 'offered'
    CHECK (status IN ('offered', 'accepted', 'declined', 'expired', 'cancelled')),
  pickup_distance_km numeric(8, 3) NOT NULL,
  offered_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz,
  reason text,
  CONSTRAINT dispatch_offers_order_attempt_key UNIQUE (order_id, attempt_no),
  -- A driver is offered a given order at most once (declines/timeouts exclude them).
  CONSTRAINT dispatch_offers_order_driver_key UNIQUE (order_id, driver_id)
);

COMMENT ON TABLE public.dispatch_offers IS
  'One row per offer of an order to a driver. Written only by dispatch functions. Also the history for fairness metrics (offers, declines, timeouts per driver).';

-- At most one open offer per order and per driver.
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_offers_one_open_per_order
  ON public.dispatch_offers (order_id) WHERE status = 'offered';
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_offers_one_open_per_driver
  ON public.dispatch_offers (driver_id) WHERE status = 'offered';
CREATE INDEX IF NOT EXISTS idx_dispatch_offers_open_expiry
  ON public.dispatch_offers (expires_at) WHERE status = 'offered';
CREATE INDEX IF NOT EXISTS idx_dispatch_offers_driver_history
  ON public.dispatch_offers (driver_id, offered_at DESC);

ALTER TABLE public.dispatch_offers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS drivers_select_own_offers ON public.dispatch_offers;
CREATE POLICY drivers_select_own_offers ON public.dispatch_offers
  FOR SELECT TO authenticated USING (driver_id = public.current_driver_id());

DROP POLICY IF EXISTS admins_select_offers ON public.dispatch_offers;
CREATE POLICY admins_select_offers ON public.dispatch_offers
  FOR SELECT TO authenticated USING (public.is_admin());

-- No INSERT/UPDATE/DELETE policies: only the dispatch functions write offers.
REVOKE ALL ON public.dispatch_offers FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.dispatch_offers TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. Core: offer an order to the next driver
-- ---------------------------------------------------------------------------
-- Result codes: OFFERED, OFFER_OPEN, NO_CANDIDATE (stays pending; the sweep
-- retries), NO_DRIVERS (search window over -> order expired), NOT_PENDING,
-- NOT_FOUND, NO_PICKUP, CONFLICT (lost a race; the sweep retries).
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
  -- Lock the order: serializes dispatch, accept, decline and timeout for it.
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
    UPDATE public.orders SET status = 'expired' WHERE id = p_order_id;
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
    -- not already offered this order (declined, timed out, released)
    AND NOT EXISTS (
      SELECT 1 FROM public.dispatch_offers f WHERE f.driver_id = d.id AND f.order_id = p_order_id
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

-- ---------------------------------------------------------------------------
-- 4. Sweep: timeouts, retries for orders without a candidate, search expiry
-- ---------------------------------------------------------------------------
-- Called every 5 s by the dispatch-sweep edge function (schedule). Returns the
-- number of orders it advanced.
CREATE OR REPLACE FUNCTION public.dispatch_sweep()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order_id uuid;
  v_count integer := 0;
BEGIN
  FOR v_order_id IN
    SELECT o.id
    FROM public.orders o
    WHERE o.status = 'pending'
      AND o.driver_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.dispatch_offers f
        WHERE f.order_id = o.id AND f.status = 'offered' AND f.expires_at > now()
      )
    ORDER BY o.created_at
    LIMIT 200
    FOR UPDATE OF o SKIP LOCKED
  LOOP
    BEGIN
      PERFORM public.dispatch_next(v_order_id);
      v_count := v_count + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'dispatch_sweep: order % failed: %', v_order_id, SQLERRM;
    END;
  END LOOP;

  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Driver RPCs
-- ---------------------------------------------------------------------------
-- The calling driver's open offer, with what the request card needs. Only the
-- customer's first name and rating are exposed before acceptance.
CREATE OR REPLACE FUNCTION public.get_my_dispatch_offer()
RETURNS TABLE (
  offer_id uuid,
  order_id uuid,
  seconds_remaining integer,
  pickup_distance_km numeric,
  pickup_address text,
  pickup_lat double precision,
  pickup_lng double precision,
  dropoff_address text,
  dropoff_lat double precision,
  dropoff_lng double precision,
  fare_amount numeric,
  vehicle_type text,
  payment_method text,
  customer_first_name text,
  customer_rating numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.id, o.id,
         greatest(ceil(extract(epoch FROM (f.expires_at - now()))), 0)::integer,
         f.pickup_distance_km,
         o.pickup_address, o.pickup_lat, o.pickup_lng,
         o.dropoff_address, o.dropoff_lat, o.dropoff_lng,
         o.fare_amount, o.vehicle_type, o.payment_method,
         c.first_name, c.rating
  FROM public.dispatch_offers f
  JOIN public.orders o ON o.id = f.order_id
  LEFT JOIN public.customers c ON c.id = o.customer_id
  WHERE f.driver_id = public.current_driver_id()
    AND f.status = 'offered'
    AND f.expires_at > now()
    AND o.status = 'pending'
    AND o.driver_id IS NULL
  LIMIT 1
$$;

-- Result codes: OK, OFFER_EXPIRED, ORDER_CANCELLED, ORDER_UNAVAILABLE,
-- NOT_YOUR_OFFER, NOT_ELIGIBLE, INSUFFICIENT_CREDIT, NOT_DRIVER.
CREATE OR REPLACE FUNCTION public.accept_dispatch_offer(p_offer_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_driver_id uuid := public.current_driver_id();
  v_order_id uuid;
  v_order record;
  v_offer record;
  v_insufficient_credit boolean := false;
BEGIN
  IF v_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  SELECT order_id INTO v_order_id
  FROM public.dispatch_offers
  WHERE id = p_offer_id AND driver_id = v_driver_id;
  IF NOT FOUND THEN
    RETURN 'NOT_YOUR_OFFER';
  END IF;

  -- Lock order, then offer (same order as dispatch_next).
  SELECT status, driver_id INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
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
    WHERE d.id = v_driver_id AND d.account_status = 'approved' AND d.driver_status = 'online'
  ) OR EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.driver_id = v_driver_id AND o.status IN ('accepted', 'in_progress')
  ) THEN
    UPDATE public.dispatch_offers
    SET status = 'cancelled', responded_at = now(), reason = 'driver_not_eligible'
    WHERE id = p_offer_id;
    PERFORM public.dispatch_next(v_order_id);
    RETURN 'NOT_ELIGIBLE';
  END IF;

  BEGIN
    -- handle_order_acceptance (unchanged) still runs here: credit minimum,
    -- active vehicle class, fee stamping.
    UPDATE public.orders
    SET status = 'accepted', driver_id = v_driver_id, accepted_at = now()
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
$$;

-- Result codes: OK, OFFER_EXPIRED, NOT_YOUR_OFFER, NOT_DRIVER.
CREATE OR REPLACE FUNCTION public.decline_dispatch_offer(p_offer_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_driver_id uuid := public.current_driver_id();
  v_order_id uuid;
  v_status text;
BEGIN
  IF v_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  SELECT order_id INTO v_order_id
  FROM public.dispatch_offers
  WHERE id = p_offer_id AND driver_id = v_driver_id;
  IF NOT FOUND THEN
    RETURN 'NOT_YOUR_OFFER';
  END IF;

  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT status INTO v_status FROM public.dispatch_offers WHERE id = p_offer_id FOR UPDATE;

  IF v_status <> 'offered' THEN
    RETURN 'OFFER_EXPIRED';
  END IF;

  UPDATE public.dispatch_offers
  SET status = 'declined', responded_at = now(), reason = 'declined'
  WHERE id = p_offer_id;

  PERFORM public.dispatch_next(v_order_id);
  RETURN 'OK';
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Triggers that keep offers consistent
-- ---------------------------------------------------------------------------
-- New order -> first offer immediately. A dispatch failure must never block
-- the booking: the sweep retries within seconds.
CREATE OR REPLACE FUNCTION public.dispatch_new_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.status = 'pending' AND NEW.driver_id IS NULL THEN
    BEGIN
      PERFORM public.dispatch_next(NEW.id);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'dispatch_new_order: order % failed: %', NEW.id, SQLERRM;
    END;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS dispatch_new_order ON public.orders;
CREATE TRIGGER dispatch_new_order
AFTER INSERT ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.dispatch_new_order();

-- Order leaves 'pending' (accepted, cancelled by the customer, expired) ->
-- close any open offer for it.
CREATE OR REPLACE FUNCTION public.close_dispatch_offers_on_order_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.dispatch_offers
  SET status = CASE WHEN NEW.status = 'accepted' AND driver_id = NEW.driver_id
                    THEN 'accepted' ELSE 'cancelled' END,
      responded_at = now(),
      reason = CASE WHEN NEW.status = 'accepted' AND driver_id = NEW.driver_id
                    THEN NULL ELSE 'order_' || NEW.status END
  WHERE order_id = NEW.id AND status = 'offered';
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS close_dispatch_offers_on_order_change ON public.orders;
CREATE TRIGGER close_dispatch_offers_on_order_change
AFTER UPDATE OF status ON public.orders
FOR EACH ROW
WHEN (OLD.status = 'pending' AND NEW.status <> 'pending')
EXECUTE FUNCTION public.close_dispatch_offers_on_order_change();

-- Driver goes offline / loses approval -> release their open offer. Only the
-- offer is touched here (no order lock, so no deadlock with accept); the sweep
-- re-dispatches the order within 5 s.
CREATE OR REPLACE FUNCTION public.release_dispatch_offers_when_unavailable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.dispatch_offers
  SET status = 'cancelled', responded_at = now(), reason = 'driver_unavailable'
  WHERE driver_id = NEW.id AND status = 'offered';
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS release_dispatch_offers_when_unavailable ON public.drivers;
CREATE TRIGGER release_dispatch_offers_when_unavailable
AFTER UPDATE OF driver_status, account_status ON public.drivers
FOR EACH ROW
WHEN (NEW.driver_status <> 'online' OR NEW.account_status <> 'approved')
EXECUTE FUNCTION public.release_dispatch_offers_when_unavailable();

-- ---------------------------------------------------------------------------
-- 7. Retire broadcast discovery and direct acceptance
-- ---------------------------------------------------------------------------
-- Drivers no longer see every pending order city-wide, and can only accept
-- through accept_dispatch_offer().
DROP POLICY IF EXISTS drivers_select_pending_orders ON public.orders;
DROP POLICY IF EXISTS drivers_accept_pending_orders ON public.orders;

-- The orders:pending broadcast published every pending order's addresses to
-- all drivers (and nothing subscribed). Function kept; trigger removed.
DROP TRIGGER IF EXISTS order_pending_broadcast_trigger ON public.orders;

-- ---------------------------------------------------------------------------
-- 8. Function privileges
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.dispatch_next(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.dispatch_sweep() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.dispatch_new_order() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.close_dispatch_offers_on_order_change() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.release_dispatch_offers_when_unavailable() FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.get_my_dispatch_offer() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.accept_dispatch_offer(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.decline_dispatch_offer(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_dispatch_offer() TO authenticated;
GRANT EXECUTE ON FUNCTION public.accept_dispatch_offer(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decline_dispatch_offer(uuid) TO authenticated;
