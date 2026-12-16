-- Phase 1E: persist trip distance across app restarts (Report 36 §3 "Known
-- limits" / §7 "Remaining work": "After a mid-trip restart, the driver app's
-- GPS distance counter (app/(driver)/trip.tsx) starts again from 0" and
-- Report 30 §12 / the order-security-hardening migration's own note:
-- "Server-derived distance from telemetry is a later improvement.").
--
-- Problem: the only record of distance driven was a React ref in
-- app/(driver)/trip.tsx, lost on every restart/crash, and the only check on
-- the client-reported actual_distance_km at completion was a coarse
-- plausibility bound (distance <= max(5, elapsed_hours * 150)) -- a modified
-- client could still send any number under that bound.
--
-- Fix: the driver's 5s telemetry ping (useDriverTelemetryPing, sent from
-- both the pre-pickup and in-trip screens) now goes through a new SECURITY
-- DEFINER RPC, report_trip_telemetry(), instead of a raw table UPDATE. The
-- RPC re-validates each fix server-side with the same filtering the client
-- already did (accuracy gate, minimum-move distance, speed cap) and
-- accumulates accepted segments into a new column, orders.telemetry_distance_km
-- -- but, same as the client's own counter, only once the order is
-- in_progress: distance driven to pickup never counted towards the fare
-- before, and still doesn't. Elapsed time between fixes is measured by the
-- SERVER's own clock, not the client's, which closes the gap where a
-- modified client could fake a slow elapsed time to smuggle an oversized
-- jump past the speed cap. Because this total lives on the order row, not in
-- app memory, it survives a restart, a crash, or a network blip: telemetry
-- pings just resume accumulating into the same row.
--
-- At completion, guard_order_changes() now uses telemetry_distance_km as the
-- authoritative distance whenever any was recorded this trip, overwriting
-- whatever the client sent in actual_distance_km. The client-submitted value
-- is only used as a fallback for the rare trip with no telemetry at all
-- (e.g. GPS unavailable throughout), where the existing plausibility bound
-- still applies. This removes the fare-inflation path the original migration
-- flagged, without changing the fare formula itself.
--
-- Not changed: calculate_fare_breakdown(), handle_order_completion() (it
-- still just reads NEW.actual_distance_km -- the guard overwrites that field
-- before the completion trigger runs, same ordering already relied on for
-- the fee/earnings fields), service credits, GPSManager (still the sole GPS
-- subscription owner -- the RPC is fed from the fix GPSManager already
-- publishes, no new subscription), dispatch, abandoned-trip handling.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
-- Distinct from the pre-existing trip_distance_km (the customer's quoted
-- route distance at booking, written by the customer app) -- this is the
-- driver's actual distance driven, server-accumulated.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS telemetry_distance_km double precision NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_telemetry_lat double precision,
  ADD COLUMN IF NOT EXISTS last_telemetry_lng double precision,
  ADD COLUMN IF NOT EXISTS last_telemetry_accuracy_m double precision,
  ADD COLUMN IF NOT EXISTS last_telemetry_at timestamptz;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_telemetry_distance_km_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_telemetry_distance_km_check
  CHECK (telemetry_distance_km >= 0);

COMMENT ON COLUMN public.orders.telemetry_distance_km IS
  'Server-accumulated distance driven this trip, built up by report_trip_telemetry() from validated GPS checkpoints. Authoritative at trip completion (see guard_order_changes()). Lives on the order row, so it survives an app restart. No client grant -- only report_trip_telemetry_core() (SECURITY DEFINER) writes it.';
COMMENT ON COLUMN public.orders.last_telemetry_at IS
  'Server time of the last GPS fix accepted by report_trip_telemetry() (or the first fix, which only seeds the checkpoint without adding distance). NULL until the first accepted fix this trip.';

-- Deliberately no GRANT INSERT/UPDATE on these five columns to authenticated
-- (same pattern as fare_amount/service_fee_amount/driver_earnings): the only
-- writer is report_trip_telemetry_core(), SECURITY DEFINER, which runs as
-- the function owner and so does not need a column grant. A direct client
-- write to any of them is rejected by Postgres before guard_order_changes()
-- even runs.

-- ---------------------------------------------------------------------------
-- 2. report_trip_telemetry(): validate-and-accumulate GPS checkpoint
-- ---------------------------------------------------------------------------
-- Same core/wrapper split as the other driver RPCs (accept_dispatch_offer,
-- decline_dispatch_offer): the core takes the driver id as a parameter, the
-- public wrapper supplies current_driver_id().
--
-- Mirrors app/(driver)/trip.tsx's trackGpsPoint() filter (accuracy <= 50m,
-- >=8m minimum move scaled by combined accuracy, <=120km/h speed cap), with
-- one deliberate difference: elapsed time is measured by the server's own
-- clock (now() - last_telemetry_at), under a row lock, never by a
-- client-supplied timestamp -- so a modified client cannot understate
-- elapsed time to sneak an oversized jump past the speed cap.
--
-- Result codes: OK | NOT_DRIVER | NOT_YOUR_ORDER | NOT_ACTIVE | INVALID_COORDINATES
CREATE OR REPLACE FUNCTION public.report_trip_telemetry_core(
  p_driver_id uuid, p_order_id uuid,
  p_lat double precision, p_lng double precision,
  p_accuracy double precision, p_heading double precision
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
  v_elapsed_s numeric;
  v_segment_km double precision;
  v_segment_m double precision;
  v_allowed_m double precision;
  v_speed_kmh double precision;
  v_min_move_m double precision;
  v_new_lat double precision;
  v_new_lng double precision;
  v_new_accuracy double precision;
  v_new_at timestamptz;
  v_new_total double precision;
BEGIN
  IF p_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  IF p_lat IS NULL OR p_lng IS NULL
     OR p_lat < -90 OR p_lat > 90 OR p_lng < -180 OR p_lng > 180 THEN
    RETURN 'INVALID_COORDINATES';
  END IF;

  SELECT id, status, telemetry_distance_km,
         last_telemetry_lat, last_telemetry_lng, last_telemetry_accuracy_m, last_telemetry_at
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id AND driver_id = p_driver_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_YOUR_ORDER';
  END IF;

  IF v_order.status NOT IN ('accepted', 'in_progress') THEN
    RETURN 'NOT_ACTIVE';
  END IF;

  -- Defaults: keep the existing checkpoint unless this fix is accepted below.
  v_new_lat := v_order.last_telemetry_lat;
  v_new_lng := v_order.last_telemetry_lng;
  v_new_accuracy := v_order.last_telemetry_accuracy_m;
  v_new_at := v_order.last_telemetry_at;
  v_new_total := v_order.telemetry_distance_km;

  -- Only the trip itself counts towards fare distance -- driving to pickup
  -- (status = 'accepted') never did on the client either: trip.tsx's own
  -- trackGpsPoint() doesn't exist until that screen mounts, at trip start.
  -- Checkpoint tracking starts clean the first time a fix arrives after
  -- in_progress, regardless of where the driver was beforehand. Only a
  -- reasonably accurate fix can seed a checkpoint or extend a segment.
  IF v_order.status = 'in_progress'
     AND p_accuracy IS NOT NULL AND p_accuracy >= 0 AND p_accuracy <= 50 THEN
    IF v_order.last_telemetry_at IS NULL THEN
      -- First usable fix since the trip started: seed the checkpoint,
      -- nothing to add yet.
      v_new_lat := p_lat;
      v_new_lng := p_lng;
      v_new_accuracy := p_accuracy;
      v_new_at := now();
    ELSE
      v_elapsed_s := extract(epoch FROM (now() - v_order.last_telemetry_at));
      IF v_elapsed_s > 0 THEN
        v_segment_km := public.distance_km(v_order.last_telemetry_lat, v_order.last_telemetry_lng, p_lat, p_lng);
        v_segment_m := v_segment_km * 1000;
        v_min_move_m := greatest(8, (coalesce(v_order.last_telemetry_accuracy_m, 0) + p_accuracy) * 2);
        v_allowed_m := greatest(8, (v_elapsed_s / 3600) * 120 * 1000);
        v_speed_kmh := v_segment_km / (v_elapsed_s / 3600);

        IF v_segment_m >= v_min_move_m AND v_segment_m <= v_allowed_m AND v_speed_kmh <= 120 THEN
          v_new_total := coalesce(v_order.telemetry_distance_km, 0) + v_segment_km;
          v_new_lat := p_lat;
          v_new_lng := p_lng;
          v_new_accuracy := p_accuracy;
          v_new_at := now();
        END IF;
        -- Rejected fixes (jitter, teleport, duplicate/out-of-order) leave the
        -- checkpoint exactly as it was, same as the client's trackGpsPoint().
      END IF;
    END IF;
  END IF;

  -- driver_current_lat/lng/heading (live position for ETA/display) are
  -- updated from every fix regardless of the accuracy gate above, same as
  -- the raw update this RPC replaces.
  UPDATE public.orders
  SET driver_current_lat = p_lat,
      driver_current_lng = p_lng,
      driver_heading = coalesce(p_heading, driver_heading),
      telemetry_distance_km = v_new_total,
      last_telemetry_lat = v_new_lat,
      last_telemetry_lng = v_new_lng,
      last_telemetry_accuracy_m = v_new_accuracy,
      last_telemetry_at = v_new_at,
      updated_at = now()
  WHERE id = p_order_id;

  RETURN 'OK';
END;
$$;

CREATE OR REPLACE FUNCTION public.report_trip_telemetry(
  p_order_id uuid, p_lat double precision, p_lng double precision,
  p_accuracy double precision, p_heading double precision
)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.report_trip_telemetry_core(public.current_driver_id(), p_order_id, p_lat, p_lng, p_accuracy, p_heading)
$$;

REVOKE EXECUTE ON FUNCTION public.report_trip_telemetry_core(uuid, uuid, double precision, double precision, double precision, double precision) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.report_trip_telemetry(uuid, double precision, double precision, double precision, double precision) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_trip_telemetry(uuid, double precision, double precision, double precision, double precision) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. guard_order_changes(): completion now trusts server telemetry first.
--
-- Full function copied from migrations/20261209190050_order-security-hardening.sql
-- (same convention as 20261210051136's redefinition of handle_order_completion):
-- the ONLY change is in the NEW.status = 'completed' branch, where the
-- server-accumulated telemetry_distance_km now overrides the client-sent
-- actual_distance_km whenever telemetry was recorded this trip. Everything
-- else, including the INSERT branch, the transition table, the per-transition
-- allowed-column lists, and the waiting-time bound, is unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_order_changes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- Columns a driver may report on an active order (live telemetry).
  c_telemetry CONSTANT text[] := ARRAY[
    'driver_current_lat', 'driver_current_lng', 'driver_heading',
    'estimated_arrival_minutes', 'distance_to_pickup_km', 'updated_at'
  ];
  v_actor text;
  v_customer_id uuid;
  v_driver_id uuid;
  v_allowed text[];
  v_changed text[];
  v_forbidden text[];
  v_elapsed_hours numeric;
  v_max_waiting numeric;
BEGIN
  -- Server-side code (definer functions, edge functions, dashboard SQL) and
  -- approved admins are not restricted here.
  IF current_user <> 'authenticated' OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  -- ----- INSERT: a new order is always a fresh, unassigned pending request.
  -- Fare columns are recomputed by order_creation_fare_trigger afterwards.
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'pending';
    NEW.driver_id := NULL;
    NEW.requested_at := now();
    NEW.created_at := now();
    NEW.updated_at := now();
    NEW.expires_at := now() + interval '3 minutes';
    NEW.accepted_at := NULL;
    NEW.driver_arrived_at := NULL;
    NEW.trip_started_at := NULL;
    NEW.completed_at := NULL;
    NEW.cancelled_at := NULL;
    NEW.cancelled_by := NULL;
    NEW.cancellation_reason := NULL;
    NEW.driver_current_lat := NULL;
    NEW.driver_current_lng := NULL;
    NEW.driver_heading := NULL;
    NEW.estimated_arrival_minutes := NULL;
    NEW.distance_to_pickup_km := NULL;
    NEW.actual_distance_km := NULL;
    NEW.actual_waiting_minutes := NULL;
    NEW.service_fee_pct := 10.00;   -- column default; re-stamped at acceptance
    NEW.service_fee_amount := 0;
    NEW.driver_earnings := 0;
    RETURN NEW;
  END IF;

  -- ----- UPDATE: work out who is acting on this order.
  v_customer_id := public.current_customer_id();
  v_driver_id := public.current_driver_id();

  IF v_customer_id IS NOT NULL AND OLD.customer_id = v_customer_id THEN
    v_actor := 'customer';
  ELSIF v_driver_id IS NOT NULL AND (
    OLD.driver_id = v_driver_id
    OR (OLD.driver_id IS NULL AND OLD.status = 'pending' AND NEW.driver_id = v_driver_id)
  ) THEN
    v_actor := 'driver';
  ELSE
    RAISE EXCEPTION 'You are not allowed to change this order.' USING ERRCODE = '42501';
  END IF;

  IF NOT public.order_status_transition_allowed(v_actor, OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'Order status cannot change from % to %.', OLD.status, NEW.status
      USING ERRCODE = '42501';
  END IF;

  -- Columns this actor may change for this transition. Everything else
  -- (ownership, route, vehicle, payment method, fares, fees, earnings,
  -- timestamps, cancellation fields) must stay exactly as it was.
  IF v_actor = 'customer' THEN
    -- Only status = 'cancelled' reaches here (see transition rules).
    v_allowed := ARRAY['status', 'cancelled_at', 'cancelled_by', 'cancellation_reason', 'updated_at'];
  ELSIF OLD.status = 'pending' THEN
    v_allowed := ARRAY['status', 'driver_id', 'accepted_at', 'updated_at'];
  ELSIF OLD.status = 'accepted' AND NEW.status = 'accepted' THEN
    v_allowed := c_telemetry || CASE WHEN OLD.driver_arrived_at IS NULL
                                     THEN ARRAY['driver_arrived_at'] ELSE ARRAY[]::text[] END;
  ELSIF OLD.status = 'accepted' AND NEW.status = 'in_progress' THEN
    v_allowed := c_telemetry || ARRAY['status', 'trip_started_at'];
  ELSIF OLD.status = 'in_progress' AND NEW.status = 'in_progress' THEN
    v_allowed := c_telemetry;
  ELSIF OLD.status = 'in_progress' AND NEW.status = 'completed' THEN
    v_allowed := c_telemetry || ARRAY['status', 'actual_distance_km', 'actual_waiting_minutes', 'completed_at'];
  ELSE
    v_allowed := ARRAY[]::text[];
  END IF;

  SELECT coalesce(array_agg(n.key ORDER BY n.key), ARRAY[]::text[])
  INTO v_changed
  FROM jsonb_each(to_jsonb(NEW)) AS n
  JOIN jsonb_each(to_jsonb(OLD)) AS o USING (key)
  WHERE n.value IS DISTINCT FROM o.value;

  SELECT coalesce(array_agg(c ORDER BY c), ARRAY[]::text[])
  INTO v_forbidden
  FROM unnest(v_changed) AS c
  WHERE NOT (c = ANY (v_allowed));

  IF cardinality(v_forbidden) > 0 THEN
    RAISE EXCEPTION 'These order fields cannot be changed: %', array_to_string(v_forbidden, ', ')
      USING ERRCODE = '42501';
  END IF;

  -- ----- Server-owned values for the allowed changes.
  IF v_actor = 'customer' THEN
    NEW.cancelled_at := now();
    NEW.cancelled_by := 'customer';
  ELSIF OLD.status = 'pending' THEN
    NEW.accepted_at := now();
  ELSIF OLD.status = 'accepted' AND NEW.status = 'accepted'
        AND NEW.driver_arrived_at IS DISTINCT FROM OLD.driver_arrived_at THEN
    NEW.driver_arrived_at := now();
  ELSIF OLD.status = 'accepted' AND NEW.status = 'in_progress' THEN
    NEW.trip_started_at := now();
  ELSIF NEW.status = 'completed' THEN
    -- Trip facts reported by the driver are bounded by server timestamps.
    IF NEW.actual_distance_km IS NULL OR NEW.actual_waiting_minutes IS NULL THEN
      RAISE EXCEPTION 'actual_distance_km and actual_waiting_minutes are required to complete a trip.';
    END IF;

    -- Server-accumulated telemetry (report_trip_telemetry(), validated fix by
    -- fix -- no duplicate points, no out-of-order timestamps, no implausible
    -- jumps) is authoritative whenever any was recorded this trip. It lives
    -- on the order row, so it survives an app restart mid-trip, unlike the
    -- app's own in-memory counter. The client-submitted value is only used as
    -- a fallback for the rare trip with no telemetry at all (e.g. GPS
    -- unavailable throughout), and stays bounded by elapsed time as before.
    IF OLD.last_telemetry_at IS NOT NULL THEN
      NEW.actual_distance_km := OLD.telemetry_distance_km;
    ELSE
      v_elapsed_hours := GREATEST(
        EXTRACT(EPOCH FROM (now() - coalesce(OLD.trip_started_at, OLD.accepted_at, now()))) / 3600,
        0
      );
      IF NEW.actual_distance_km > GREATEST(5, v_elapsed_hours * 150) THEN
        RAISE EXCEPTION 'Reported trip distance (% km) is not possible for the trip time.', NEW.actual_distance_km
          USING ERRCODE = '22023';
      END IF;
    END IF;

    v_max_waiting := CASE
      WHEN OLD.driver_arrived_at IS NOT NULL AND OLD.trip_started_at IS NOT NULL
        THEN ceil(GREATEST(EXTRACT(EPOCH FROM (OLD.trip_started_at - OLD.driver_arrived_at)), 0) / 60)
      ELSE 0
    END + 2;  -- tolerance for device/server clock differences
    IF NEW.actual_waiting_minutes > v_max_waiting THEN
      RAISE EXCEPTION 'Reported waiting time (% min) exceeds the recorded wait.', NEW.actual_waiting_minutes
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
