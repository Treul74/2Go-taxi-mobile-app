-- Phase 1C: driver cancellation after acceptance, automatic reassignment,
-- customer cancellation RPC, and non-cash payment safety (Audit 30 §9 C,
-- §10, §18 Phase 1 plan; Audit 34 §7).
--
-- Driver cancels an accepted ride (driver_cancel_order):
--   one transaction, order row locked first (same lock order as dispatch):
--   record the cancellation (order_driver_cancellations, unique per
--   order+driver -> a retry is a no-op), close the driver's offer (the
--   existing unique (order_id, driver_id) on dispatch_offers then excludes
--   that driver from this order for good), return the order to 'pending'
--   with a fresh search window, and run the existing dispatch_next() for the
--   next nearest eligible driver. No driver left -> the sweep keeps trying
--   until the window ends, then the order is 'expired' with
--   expired_reason = 'no_drivers_available'.
--
-- Preserved: customer, pickup, drop-off, vehicle, payment method, quoted fare.
-- Service fee: still stamped at acceptance (handle_order_acceptance,
-- unchanged) and deducted once, at completion (handle_order_completion,
-- unchanged), so a reassigned order is never charged twice.
--
-- Not changed: service credits / subscription functions, H3, GPSManager,
-- NavigationEngine, the order security guard (guard_order_changes) and its
-- transition table. Drivers still cannot cancel with a direct UPDATE: only
-- this RPC can move an accepted order away from its driver.

-- ---------------------------------------------------------------------------
-- 1. Settings and reason lists (single source of truth)
-- ---------------------------------------------------------------------------
-- Search window given to an order each time it goes back to dispatch. Same
-- length as the window guard_order_changes() gives a new booking.
CREATE OR REPLACE FUNCTION public.dispatch_search_window()
RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT interval '3 minutes' $$;

CREATE OR REPLACE FUNCTION public.driver_cancellation_reasons()
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
  SELECT ARRAY[
    'customer_no_show', 'customer_unreachable', 'customer_asked_to_cancel',
    'pickup_unreachable', 'vehicle_problem', 'safety_concern', 'emergency', 'other'
  ]
$$;

-- The original database values plus the values the customer app offers.
CREATE OR REPLACE FUNCTION public.customer_cancellation_reasons()
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
  SELECT ARRAY[
    'driver_too_far', 'changed_mind', 'payment_failure', 'wait_time', 'other',
    'changed_plans', 'long_wait', 'wrong_location', 'found_alternative', 'price_too_high'
  ]
$$;

-- Payment methods the platform can actually settle today. Only cash: there
-- is no payment capture for card / mobile money yet, so a non-cash order
-- would credit the driver money the platform never collected. Add a method
-- here only together with its payment capture.
CREATE OR REPLACE FUNCTION public.payment_method_enabled(p_method text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT coalesce(p_method, 'cash') = 'cash' $$;

-- ---------------------------------------------------------------------------
-- 2. orders columns and constraints
-- ---------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS reassignment_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expired_reason text;

COMMENT ON COLUMN public.orders.reassignment_count IS
  'How many times an assigned driver cancelled and the order went back to dispatch. Server-written only.';
COMMENT ON COLUMN public.orders.expired_reason IS
  'Why the order expired (no_drivers_available). Server-written only.';

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_expired_reason_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_expired_reason_check
  CHECK (expired_reason IS NULL OR expired_reason IN ('no_drivers_available'));

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_cancelled_by_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_cancelled_by_check
  CHECK (cancelled_by IS NULL OR cancelled_by IN ('customer', 'driver', 'system'));

-- Literal list = customer_cancellation_reasons() + driver_cancellation_reasons().
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_cancellation_reason_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_cancellation_reason_check
  CHECK (cancellation_reason IS NULL OR cancellation_reason IN (
    'driver_too_far', 'changed_mind', 'payment_failure', 'wait_time', 'other',
    'changed_plans', 'long_wait', 'wrong_location', 'found_alternative', 'price_too_high',
    'customer_no_show', 'customer_unreachable', 'customer_asked_to_cancel',
    'pickup_unreachable', 'vehicle_problem', 'safety_concern', 'emergency'
  ));

-- ---------------------------------------------------------------------------
-- 3. Driver cancellation history
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_driver_cancellations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders (id) ON DELETE CASCADE,
  driver_id uuid NOT NULL REFERENCES public.drivers (id) ON DELETE CASCADE,
  reason text NOT NULL,
  -- 1 for the first driver cancellation on the order, 2 for the second, ...
  reassignment_no integer NOT NULL CHECK (reassignment_no > 0),
  driver_arrived_at timestamptz,
  cancelled_at timestamptz NOT NULL DEFAULT now(),
  -- One cancellation per driver per order: makes the RPC idempotent.
  CONSTRAINT order_driver_cancellations_order_driver_key UNIQUE (order_id, driver_id),
  CONSTRAINT order_driver_cancellations_reason_check CHECK (reason IN (
    'customer_no_show', 'customer_unreachable', 'customer_asked_to_cancel',
    'pickup_unreachable', 'vehicle_problem', 'safety_concern', 'emergency', 'other'
  ))
);

COMMENT ON TABLE public.order_driver_cancellations IS
  'Every cancellation of an accepted order by its assigned driver (cancelled_by = driver). Written only by driver_cancel_order().';

CREATE INDEX IF NOT EXISTS idx_order_driver_cancellations_driver
  ON public.order_driver_cancellations (driver_id, cancelled_at DESC);

ALTER TABLE public.order_driver_cancellations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS drivers_select_own_cancellations ON public.order_driver_cancellations;
CREATE POLICY drivers_select_own_cancellations ON public.order_driver_cancellations
  FOR SELECT TO authenticated USING (driver_id = public.current_driver_id());

DROP POLICY IF EXISTS admins_select_cancellations ON public.order_driver_cancellations;
CREATE POLICY admins_select_cancellations ON public.order_driver_cancellations
  FOR SELECT TO authenticated USING (public.is_admin());

REVOKE ALL ON public.order_driver_cancellations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_driver_cancellations TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. Client inserts: new server-owned columns start clean; non-cash blocked
-- ---------------------------------------------------------------------------
-- Runs after guard_order_changes (trigger names sort alphabetically).
CREATE OR REPLACE FUNCTION public.guard_order_insert_dispatch_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'authenticated' OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  NEW.reassignment_count := 0;
  NEW.expired_reason := NULL;

  IF NOT public.payment_method_enabled(NEW.payment_method) THEN
    RAISE EXCEPTION 'Only cash payments are available right now.' USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_order_insert_dispatch_fields ON public.orders;
CREATE TRIGGER guard_order_insert_dispatch_fields
BEFORE INSERT ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.guard_order_insert_dispatch_fields();

-- ---------------------------------------------------------------------------
-- 5. dispatch_next: unchanged except (a) drivers who cancelled this order are
--    excluded explicitly (also covers orders accepted before Phase 1B, which
--    have no offer row), (b) expiry records expired_reason.
-- ---------------------------------------------------------------------------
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
-- 6. accept_dispatch_offer: unchanged except that a replacement driver's
--    acceptance clears the previous driver's cancellation fields on the order
--    (the history stays in order_driver_cancellations).
-- ---------------------------------------------------------------------------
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
    SET status = 'accepted', driver_id = v_driver_id, accepted_at = now(),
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
$$;

-- ---------------------------------------------------------------------------
-- 7. Driver cancellation RPC
-- ---------------------------------------------------------------------------
-- Result codes:
--   OK                 cancelled; the order is back with dispatch
--   ALREADY_CANCELLED  this driver already cancelled this order (safe retry)
--   INVALID_REASON     reason missing or not in driver_cancellation_reasons()
--   NOT_DRIVER         caller has no driver profile
--   NOT_FOUND          no such order
--   NOT_YOUR_ORDER     the caller is not the assigned driver
--   TRIP_IN_PROGRESS   the trip has started; cannot be cancelled here
--   ORDER_COMPLETED    completed rides cannot be cancelled
--   ORDER_CANCELLED    the customer already cancelled
--   ORDER_CLOSED       the order is no longer active (expired)
CREATE OR REPLACE FUNCTION public.driver_cancel_order(p_order_id uuid, p_reason text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_driver_id uuid := public.current_driver_id();
  v_order record;
BEGIN
  IF v_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  IF p_reason IS NULL OR NOT (p_reason = ANY (public.driver_cancellation_reasons())) THEN
    RETURN 'INVALID_REASON';
  END IF;

  -- Lock the order first (same lock order as dispatch, accept and decline).
  SELECT id, status, driver_id, driver_arrived_at, reassignment_count
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  -- A retry after a lost response: report success without doing it twice.
  IF EXISTS (
    SELECT 1 FROM public.order_driver_cancellations
    WHERE order_id = p_order_id AND driver_id = v_driver_id
  ) THEN
    RETURN 'ALREADY_CANCELLED';
  END IF;

  IF v_order.driver_id IS DISTINCT FROM v_driver_id THEN
    RETURN 'NOT_YOUR_ORDER';
  END IF;

  CASE v_order.status
    WHEN 'accepted' THEN NULL;
    WHEN 'in_progress' THEN RETURN 'TRIP_IN_PROGRESS';
    WHEN 'completed' THEN RETURN 'ORDER_COMPLETED';
    WHEN 'cancelled' THEN RETURN 'ORDER_CANCELLED';
    ELSE RETURN 'ORDER_CLOSED';
  END CASE;

  INSERT INTO public.order_driver_cancellations (
    order_id, driver_id, reason, reassignment_no, driver_arrived_at
  ) VALUES (
    p_order_id, v_driver_id, p_reason, v_order.reassignment_count + 1, v_order.driver_arrived_at
  );

  -- The driver's own (accepted) offer becomes 'cancelled'. The row stays, so
  -- the unique (order_id, driver_id) keeps them out of this order for good.
  UPDATE public.dispatch_offers
  SET status = 'cancelled', responded_at = now(), reason = 'driver_cancelled'
  WHERE order_id = p_order_id AND driver_id = v_driver_id;

  -- Defensive: no other offer should be open while the order was accepted.
  UPDATE public.dispatch_offers
  SET status = 'cancelled', responded_at = now(), reason = 'order_reassigned'
  WHERE order_id = p_order_id AND status = 'offered';

  -- Back to dispatch. Customer, route, vehicle, payment method and quoted
  -- fare are untouched; the previous driver's trip state is cleared.
  UPDATE public.orders
  SET status = 'pending',
      driver_id = NULL,
      accepted_at = NULL,
      driver_arrived_at = NULL,
      driver_current_lat = NULL,
      driver_current_lng = NULL,
      driver_heading = NULL,
      estimated_arrival_minutes = NULL,
      distance_to_pickup_km = NULL,
      cancelled_by = 'driver',
      cancellation_reason = p_reason,
      cancelled_at = now(),
      reassignment_count = reassignment_count + 1,
      expires_at = now() + public.dispatch_search_window()
  WHERE id = p_order_id;

  UPDATE public.drivers
  SET total_cancelled_rides = coalesce(total_cancelled_rides, 0) + 1
  WHERE id = v_driver_id;

  -- Offer to the next driver now. A failure here must not undo the
  -- cancellation: dispatch_sweep retries within seconds.
  BEGIN
    PERFORM public.dispatch_next(p_order_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'driver_cancel_order: re-dispatch of % failed: %', p_order_id, SQLERRM;
  END;

  RETURN 'OK';
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Customer cancellation RPC (persists the reason; same rules as the
--    order security guard: pending or accepted only)
-- ---------------------------------------------------------------------------
-- Result codes: OK, ALREADY_CANCELLED, INVALID_REASON, NOT_CUSTOMER,
-- NOT_FOUND, TRIP_IN_PROGRESS, ORDER_COMPLETED, ORDER_CLOSED.
CREATE OR REPLACE FUNCTION public.customer_cancel_order(p_order_id uuid, p_reason text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_customer_id uuid := public.current_customer_id();
  v_order record;
BEGIN
  IF v_customer_id IS NULL THEN
    RETURN 'NOT_CUSTOMER';
  END IF;

  IF p_reason IS NOT NULL AND NOT (p_reason = ANY (public.customer_cancellation_reasons())) THEN
    RETURN 'INVALID_REASON';
  END IF;

  SELECT id, status, customer_id, cancelled_by
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND OR v_order.customer_id IS DISTINCT FROM v_customer_id THEN
    RETURN 'NOT_FOUND';
  END IF;

  CASE v_order.status
    WHEN 'pending', 'accepted' THEN NULL;
    WHEN 'cancelled' THEN
      RETURN CASE WHEN v_order.cancelled_by = 'customer' THEN 'ALREADY_CANCELLED' ELSE 'ORDER_CLOSED' END;
    WHEN 'in_progress' THEN RETURN 'TRIP_IN_PROGRESS';
    WHEN 'completed' THEN RETURN 'ORDER_COMPLETED';
    ELSE RETURN 'ORDER_CLOSED';
  END CASE;

  -- close_dispatch_offers_on_order_change closes an open offer (pending).
  UPDATE public.orders
  SET status = 'cancelled',
      cancelled_by = 'customer',
      cancellation_reason = p_reason,
      cancelled_at = now()
  WHERE id = p_order_id;

  RETURN 'OK';
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Realtime payload: add the fields the customer app needs to tell
--    "driver cancelled, searching again" and "no drivers" apart. Existing
--    keys unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.notify_order_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  PERFORM realtime.publish(
    'order:' || NEW.id::text,
    'order_updated',
    jsonb_build_object(
      'id', NEW.id,
      'status', NEW.status,
      'driver_id', NEW.driver_id,
      'driver_heading', NEW.driver_heading,
      'driver_current_lat', NEW.driver_current_lat,
      'driver_current_lng', NEW.driver_current_lng,
      'estimated_arrival_minutes', NEW.estimated_arrival_minutes,
      'distance_to_pickup_km', NEW.distance_to_pickup_km,
      'trip_started_at', NEW.trip_started_at,
      'driver_arrived_at', NEW.driver_arrived_at,
      'completed_at', NEW.completed_at,
      'fare_amount', NEW.fare_amount,
      'updated_at', NEW.updated_at,
      'accepted_at', NEW.accepted_at,
      'cancelled_by', NEW.cancelled_by,
      'cancellation_reason', NEW.cancellation_reason,
      'reassignment_count', NEW.reassignment_count,
      'expired_reason', NEW.expired_reason,
      'expires_at', NEW.expires_at
    )
  );

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 10. add_driver_earnings(): restored for platform-collected payments
--     (called by handle_order_completion for card / airtel_money /
--     mtn_money). Uses the existing earnings_transactions ledger as-is:
--     balance_after = running sum of this driver's ledger rows. Idempotent
--     per order for trip_earning. Server-only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.add_driver_earnings(
  p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text
)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_existing numeric;
  v_new_balance numeric;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero for adding driver earnings';
  END IF;
  IF p_type NOT IN ('trip_earning', 'adjustment') THEN
    RAISE EXCEPTION 'Unsupported earnings transaction type: %', p_type;
  END IF;

  -- Serialize ledger writes per driver.
  PERFORM 1 FROM public.drivers WHERE id = p_driver_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Driver % not found', p_driver_id;
  END IF;

  -- One trip_earning per order.
  IF p_type = 'trip_earning' AND p_order_id IS NOT NULL THEN
    SELECT balance_after INTO v_existing
    FROM public.earnings_transactions
    WHERE driver_id = p_driver_id AND order_id = p_order_id AND type = 'trip_earning'
    LIMIT 1;
    IF FOUND THEN
      RETURN v_existing;
    END IF;
  END IF;

  SELECT coalesce(sum(amount), 0) + p_amount INTO v_new_balance
  FROM public.earnings_transactions
  WHERE driver_id = p_driver_id;

  INSERT INTO public.earnings_transactions (driver_id, order_id, type, amount, balance_after)
  VALUES (p_driver_id, p_order_id, p_type, p_amount, v_new_balance);

  RETURN v_new_balance;
END;
$$;

-- The ledger is written only by add_driver_earnings (RLS already allowed no
-- client writes; remove the unused write grants as well).
REVOKE INSERT, UPDATE, DELETE ON public.earnings_transactions FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 11. Function privileges
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.dispatch_next(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.add_driver_earnings(uuid, numeric, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.guard_order_insert_dispatch_fields() FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.accept_dispatch_offer(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.driver_cancel_order(uuid, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.customer_cancel_order(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_dispatch_offer(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.driver_cancel_order(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.customer_cancel_order(uuid, text) TO authenticated;
