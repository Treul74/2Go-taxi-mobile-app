-- Driver cargo delivery lifecycle (Task: IMPLEMENT THE COMPLETE DRIVER
-- CARGO DELIVERY LIFECYCLE). Two additions, both "genuinely missing
-- delivery-specific fields" per the task's own instruction -- no new
-- orders.status value is introduced anywhere in this migration.
--
-- 1. "Confirm arrival at drop-off" needs its own backend timestamp, distinct
-- from "Confirm package delivered" (completion). Taxi has no equivalent
-- concept, so this is a new column: dropoff_arrived_at, shaped and guarded
-- exactly like driver_arrived_at already is for "arrived at pickup"
-- (accepted -> accepted) -- here it's allowed once under in_progress ->
-- in_progress, the same status the trip is already in while driving to
-- drop-off. Status itself never changes for this step, so
-- order_status_transition_allowed() needs no change: its same-status branch
-- already permits p_actor = 'driver' AND p_from IN ('accepted','in_progress').
--
-- 2. get_my_dispatch_offer_v3() adds trip_distance_km/trip_duration_minutes
-- (already computed server-side at order creation -- see
-- migrations/20261213140000_create-delivery-order-function.sql) and the
-- delivery's package_note ("package description") to the pre-accept offer,
-- so a driver can judge a delivery offer (parcel size/weight noted by the
-- customer, real route distance/time) before accepting, per the task's
-- "package description and weight... distance and estimated delivery time"
-- requirement. recipient_name, recipient_phone, pickup_comment,
-- dropoff_comment and courier_tier are deliberately NOT included here --
-- those stay readable only after acceptance via fetchAssignedDeliveryDetails()
-- (RLS drivers_select_assigned_delivery_details), per the task's privacy
-- requirement and get_my_dispatch_offer_v2()'s own original design.
-- get_my_dispatch_offer_v2() is kept, unmodified: Postgres refuses
-- CREATE OR REPLACE on a table-returning function when the column list
-- changes, so a new version is required, same as when v2 replaced v1.
--
-- No weight/category field exists anywhere in the schema and nothing
-- collects one from the customer (delivery_details has only the single
-- free-text package_note) -- "weight" from the task's driver-request list is
-- therefore not implemented here; it is a genuinely missing dependency,
-- reported in audit_reports/73_driver-delivery-lifecycle_14-12.md rather than
-- invented.

-- 1a. New column, mirroring driver_arrived_at's shape exactly.
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS dropoff_arrived_at timestamptz NULL;

-- 1b. guard_order_changes(): reset dropoff_arrived_at on insert, and allow
-- the assigned driver to set it exactly once while in_progress.
CREATE OR REPLACE FUNCTION public.guard_order_changes()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
    NEW.dropoff_arrived_at := NULL;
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
    -- Same one-shot pattern as driver_arrived_at above: dropoff_arrived_at
    -- may only be set once per trip, and only while still unset. This is
    -- the new "Confirm arrival at drop-off" event.
    v_allowed := c_telemetry || CASE WHEN OLD.dropoff_arrived_at IS NULL
                                     THEN ARRAY['dropoff_arrived_at'] ELSE ARRAY[]::text[] END;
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
  ELSIF OLD.status = 'in_progress' AND NEW.status = 'in_progress'
        AND NEW.dropoff_arrived_at IS DISTINCT FROM OLD.dropoff_arrived_at THEN
    NEW.dropoff_arrived_at := now();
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
$function$;

-- 2. get_my_dispatch_offer_v3(): v2's columns plus trip_distance_km,
-- trip_duration_minutes and package_note. See the header comment above for
-- why these three and not recipient/courier fields.
CREATE OR REPLACE FUNCTION public.get_my_dispatch_offer_v3()
 RETURNS TABLE(offer_id uuid, order_id uuid, seconds_remaining integer, pickup_distance_km numeric, pickup_address text, pickup_lat double precision, pickup_lng double precision, dropoff_address text, dropoff_lat double precision, dropoff_lng double precision, fare_amount numeric, vehicle_type text, payment_method text, customer_first_name text, customer_rating numeric, order_type text, trip_distance_km double precision, trip_duration_minutes integer, package_description text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT f.id, o.id,
         greatest(ceil(extract(epoch FROM (f.expires_at - now()))), 0)::integer,
         f.pickup_distance_km,
         o.pickup_address, o.pickup_lat, o.pickup_lng,
         o.dropoff_address, o.dropoff_lat, o.dropoff_lng,
         o.fare_amount, o.vehicle_type, o.payment_method,
         c.first_name, c.rating,
         o.order_type,
         o.trip_distance_km, o.trip_duration_minutes,
         d.package_note
  FROM public.dispatch_offers f
  JOIN public.orders o ON o.id = f.order_id
  LEFT JOIN public.customers c ON c.id = o.customer_id
  LEFT JOIN public.delivery_details d ON d.order_id = o.id
  WHERE f.driver_id = public.current_driver_id()
    AND f.status = 'offered'
    AND f.expires_at > now()
    AND o.status = 'pending'
    AND o.driver_id IS NULL
  LIMIT 1
$function$;

COMMENT ON FUNCTION public.get_my_dispatch_offer_v3() IS
  'Driver offer poll (v3): adds trip_distance_km, trip_duration_minutes and the delivery package_note ("package description") to v2''s columns, so a driver can judge a delivery offer before accepting. Still excludes recipient_name, recipient_phone, pickup_comment, dropoff_comment and courier_tier, which remain readable only after acceptance via fetchAssignedDeliveryDetails() (RLS drivers_select_assigned_delivery_details). get_my_dispatch_offer_v2() is kept, unmodified, for the same reason it replaced v1: Postgres refuses CREATE OR REPLACE on a table-returning function when the column list changes.';

REVOKE ALL ON FUNCTION public.get_my_dispatch_offer_v3() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_dispatch_offer_v3() TO authenticated;
