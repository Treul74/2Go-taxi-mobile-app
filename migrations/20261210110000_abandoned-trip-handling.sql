-- Phase 1D: abandoned-trip handling.
--
-- 1. drivers.last_seen_at: server time of the driver's last sign of life,
--    from either the dispatch location publisher (update_driver_location) or
--    trip telemetry on an active order. Unlike location_updated_at it is not
--    cleared when the driver goes offline, so an assigned driver who went
--    offline or lost the app still ages out.
-- 2. abandoned_trip_sweep(), run from dispatch_sweep():
--    a. accepted orders whose driver has been silent for
--       abandoned_pickup_after() go back to dispatch (cancelled_by='system',
--       reason 'driver_unresponsive'); that driver is excluded for good, like a
--       driver cancellation.
--    b. accepted / in_progress orders with no driver at all (legacy rows the
--       current flow can't produce) are cancelled ('orphaned_assignment').
--    c. in_progress trips whose driver has been silent for
--       abandoned_trip_after() are only FLAGGED (orders.abandoned_at) for
--       review. They are not closed: closing would skip the completion service
--       fee, and the driver stays ineligible for new offers until the trip is
--       completed (the app restores it on next launch).

-- ---------------------------------------------------------------------------
-- 1. Settings
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.abandoned_pickup_after()
RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT interval '15 minutes' $$;

CREATE OR REPLACE FUNCTION public.abandoned_trip_after()
RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT interval '4 hours' $$;

-- ---------------------------------------------------------------------------
-- 2. Columns and constraints
-- ---------------------------------------------------------------------------
ALTER TABLE public.drivers ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
UPDATE public.drivers SET last_seen_at = location_updated_at
WHERE last_seen_at IS NULL AND location_updated_at IS NOT NULL;

COMMENT ON COLUMN public.drivers.last_seen_at IS
  'Server time of the driver''s last location publish or trip telemetry. Server-maintained; not cleared on going offline.';

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS abandoned_at timestamptz;
COMMENT ON COLUMN public.orders.abandoned_at IS
  'Set by abandoned_trip_sweep() when an in_progress trip''s driver has been silent for abandoned_trip_after(). For review; the trip stays open.';

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_cancellation_reason_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_cancellation_reason_check
  CHECK (cancellation_reason IS NULL OR cancellation_reason IN (
    'driver_too_far', 'changed_mind', 'payment_failure', 'wait_time', 'other',
    'changed_plans', 'long_wait', 'wrong_location', 'found_alternative', 'price_too_high',
    'customer_no_show', 'customer_unreachable', 'customer_asked_to_cancel',
    'pickup_unreachable', 'vehicle_problem', 'safety_concern', 'emergency',
    'driver_unresponsive', 'orphaned_assignment'
  ));

ALTER TABLE public.order_driver_cancellations
  DROP CONSTRAINT IF EXISTS order_driver_cancellations_reason_check;
ALTER TABLE public.order_driver_cancellations
  ADD CONSTRAINT order_driver_cancellations_reason_check CHECK (reason IN (
    'customer_no_show', 'customer_unreachable', 'customer_asked_to_cancel',
    'pickup_unreachable', 'vehicle_problem', 'safety_concern', 'emergency', 'other',
    'driver_unresponsive'
  ));

CREATE INDEX IF NOT EXISTS orders_active_driver_idx
  ON public.orders (status, driver_id) WHERE status IN ('accepted', 'in_progress');

-- ---------------------------------------------------------------------------
-- 3. last_seen_at maintenance
-- ---------------------------------------------------------------------------
-- Clients can never set it. Server code (SECURITY DEFINER) sets it with every
-- accepted location write.
CREATE OR REPLACE FUNCTION public.track_driver_last_seen()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'authenticated' AND NOT public.is_admin() THEN
    NEW.last_seen_at := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.last_seen_at END;
    RETURN NEW;
  END IF;

  IF NEW.location_updated_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.location_updated_at IS DISTINCT FROM OLD.location_updated_at) THEN
    NEW.last_seen_at := greatest(coalesce(NEW.last_seen_at, NEW.location_updated_at), NEW.location_updated_at);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS track_driver_last_seen ON public.drivers;
CREATE TRIGGER track_driver_last_seen
BEFORE INSERT OR UPDATE ON public.drivers
FOR EACH ROW EXECUTE FUNCTION public.track_driver_last_seen();

-- Trip telemetry from the assigned driver (useDriverTelemetryPing, every 5 s)
-- counts as a sign of life. Throttled to one drivers write per 20 s.
-- SECURITY DEFINER so the write is not reset by track_driver_last_seen.
CREATE OR REPLACE FUNCTION public.touch_driver_last_seen_from_telemetry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.drivers
  SET last_seen_at = now()
  WHERE id = NEW.driver_id
    AND (last_seen_at IS NULL OR last_seen_at < now() - interval '20 seconds');
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.touch_driver_last_seen_from_telemetry() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS touch_driver_last_seen_from_telemetry ON public.orders;
CREATE TRIGGER touch_driver_last_seen_from_telemetry
AFTER UPDATE OF driver_current_lat, driver_current_lng ON public.orders
FOR EACH ROW
WHEN (NEW.driver_id IS NOT NULL
      AND NEW.status IN ('accepted', 'in_progress')
      AND NEW.driver_current_lat IS NOT NULL
      AND (NEW.driver_current_lat IS DISTINCT FROM OLD.driver_current_lat
           OR NEW.driver_current_lng IS DISTINCT FROM OLD.driver_current_lng))
EXECUTE FUNCTION public.touch_driver_last_seen_from_telemetry();

-- ---------------------------------------------------------------------------
-- 4. Release an unresponsive driver (accepted, before the trip starts)
-- ---------------------------------------------------------------------------
-- Same effect as a driver cancellation, done by the system: the driver is
-- recorded in order_driver_cancellations (so never re-offered this order),
-- their offer is closed, and the order goes back to dispatch with a fresh
-- search window and the customer, route and quoted fare unchanged. The
-- driver's cancellation counter is NOT incremented (it may be a dead phone).
-- Result: OK | NOT_FOUND | NOT_ACCEPTED | DRIVER_ACTIVE
CREATE OR REPLACE FUNCTION public.release_unresponsive_driver(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
  v_last_seen timestamptz;
BEGIN
  SELECT id, status, driver_id, accepted_at, driver_arrived_at, reassignment_count
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_order.status <> 'accepted' OR v_order.driver_id IS NULL THEN
    RETURN 'NOT_ACCEPTED';
  END IF;

  -- Re-check under the lock: the driver may have come back meanwhile.
  SELECT d.last_seen_at INTO v_last_seen FROM public.drivers d WHERE d.id = v_order.driver_id;
  IF greatest(v_last_seen, v_order.accepted_at, v_order.driver_arrived_at)
       > now() - public.abandoned_pickup_after() THEN
    RETURN 'DRIVER_ACTIVE';
  END IF;

  INSERT INTO public.order_driver_cancellations (
    order_id, driver_id, reason, reassignment_no, driver_arrived_at
  ) VALUES (
    p_order_id, v_order.driver_id, 'driver_unresponsive',
    v_order.reassignment_count + 1, v_order.driver_arrived_at
  )
  ON CONFLICT (order_id, driver_id) DO NOTHING;

  UPDATE public.dispatch_offers
  SET status = 'cancelled', responded_at = now(), reason = 'driver_unresponsive'
  WHERE order_id = p_order_id AND driver_id = v_order.driver_id;

  UPDATE public.dispatch_offers
  SET status = 'cancelled', responded_at = now(), reason = 'order_reassigned'
  WHERE order_id = p_order_id AND status = 'offered';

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
      cancelled_by = 'system',
      cancellation_reason = 'driver_unresponsive',
      cancelled_at = now(),
      reassignment_count = reassignment_count + 1,
      expires_at = now() + public.dispatch_search_window()
  WHERE id = p_order_id;

  BEGIN
    PERFORM public.dispatch_next(p_order_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'release_unresponsive_driver: re-dispatch of % failed: %', p_order_id, SQLERRM;
  END;

  RETURN 'OK';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.release_unresponsive_driver(uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. The sweep
-- ---------------------------------------------------------------------------
-- Returns the number of orders it changed.
CREATE OR REPLACE FUNCTION public.abandoned_trip_sweep()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order_id uuid;
  v_count integer := 0;
  v_n integer;
BEGIN
  -- b. No driver on an assigned order: nothing to recover, close it.
  UPDATE public.orders o
  SET status = 'cancelled',
      cancelled_by = 'system',
      cancellation_reason = 'orphaned_assignment',
      cancelled_at = now()
  WHERE o.id IN (
    SELECT id FROM public.orders
    WHERE status IN ('accepted', 'in_progress') AND driver_id IS NULL
    LIMIT 200
    FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_count := v_count + v_n;

  -- a. Silent driver before pickup: back to dispatch.
  FOR v_order_id IN
    SELECT o.id
    FROM public.orders o
    JOIN public.drivers d ON d.id = o.driver_id
    WHERE o.status = 'accepted'
      AND greatest(d.last_seen_at, o.accepted_at, o.driver_arrived_at)
            <= now() - public.abandoned_pickup_after()
    ORDER BY o.accepted_at
    LIMIT 100
  LOOP
    BEGIN
      IF public.release_unresponsive_driver(v_order_id) = 'OK' THEN
        v_count := v_count + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'abandoned_trip_sweep: order % failed: %', v_order_id, SQLERRM;
    END;
  END LOOP;

  -- c. Silent driver mid-trip: flag for review, keep the trip open.
  UPDATE public.orders o
  SET abandoned_at = now()
  FROM public.drivers d
  WHERE d.id = o.driver_id
    AND o.status = 'in_progress'
    AND o.abandoned_at IS NULL
    AND greatest(d.last_seen_at, o.trip_started_at, o.accepted_at)
          <= now() - public.abandoned_trip_after();
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_count := v_count + v_n;

  RETURN v_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.abandoned_trip_sweep() FROM PUBLIC, anon, authenticated;

-- dispatch_sweep (Phase 1B, every 5 s) now also runs the abandoned-trip
-- sweep. Its own body is unchanged; a failure in the new part never blocks
-- dispatch.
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

  BEGIN
    v_count := v_count + public.abandoned_trip_sweep();
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'dispatch_sweep: abandoned_trip_sweep failed: %', SQLERRM;
  END;

  RETURN v_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.dispatch_sweep() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Realtime payload: tell the customer app about the abandonment flag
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
      'expires_at', NEW.expires_at,
      'abandoned_at', NEW.abandoned_at
    )
  );

  RETURN NEW;
END;
$function$;
