-- Order security hardening (Audit 30 §12 / §19, Audit 28 F5 / F12).
--
-- Problems fixed:
--   * Drivers could UPDATE every orders column on their active orders, including
--     service_fee_pct / fare / driver_earnings / actual_distance_km, so a modified
--     client could complete a trip with a 0 % platform fee or an inflated fare.
--   * No status-transition guard: completed orders could be moved, in-progress
--     trips moved back to accepted, ownership columns rewritten.
--   * Customers could "cancel" in-progress or completed orders, and change any
--     other column in the same request.
--   * Customers could INSERT orders with arbitrary lifecycle / financial values.
--
-- Approach: one BEFORE INSERT/UPDATE trigger (guard_order_changes) that applies
-- only to direct client writes (current_user = 'authenticated') by non-admins.
-- Server-side code is unaffected: SECURITY DEFINER triggers/functions run as
-- their owner, and the expire-stale-orders edge function uses the project API key.
-- The guard fires before the fare/fee triggers (trigger names sort
-- alphabetically: guard_ < order_ < update_), so it only ever sees what the
-- client sent; the server triggers then compute the financial fields.
--
-- Column GRANTs are deliberately not narrowed: the admin dashboard uses the same
-- 'authenticated' role (is_admin() bypasses the guard).
--
-- Service credits: NOT touched. handle_order_acceptance (minimum balance check),
-- handle_order_completion (fee deduction), get_minimum_service_credit_balance,
-- add_/deduct_service_credits are unchanged.

-- ---------------------------------------------------------------------------
-- 1. Single source of truth for allowed status transitions per actor.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.order_status_transition_allowed(
  p_actor text, p_from text, p_to text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    -- Same-status updates (telemetry, arrival) only by the assigned driver
    -- while the order is still active.
    WHEN p_from = p_to THEN p_actor = 'driver' AND p_from IN ('accepted', 'in_progress')
    WHEN p_actor = 'customer' THEN
      (p_from, p_to) IN (('pending', 'cancelled'), ('accepted', 'cancelled'))
    WHEN p_actor = 'driver' THEN
      (p_from, p_to) IN (('pending', 'accepted'), ('accepted', 'in_progress'), ('in_progress', 'completed'))
      -- Future driver cancellation (not enabled by this migration): add
      -- ('accepted', 'cancelled') here together with cancelled_by = 'driver'
      -- in orders_cancelled_by_check and a matching branch in
      -- guard_order_changes() below.
    ELSE false
  END;
$$;

REVOKE EXECUTE ON FUNCTION public.order_status_transition_allowed(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.order_status_transition_allowed(text, text, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. Guard trigger.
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
    -- (Server-derived distance from telemetry is a later improvement.)
    IF NEW.actual_distance_km IS NULL OR NEW.actual_waiting_minutes IS NULL THEN
      RAISE EXCEPTION 'actual_distance_km and actual_waiting_minutes are required to complete a trip.';
    END IF;

    v_elapsed_hours := GREATEST(
      EXTRACT(EPOCH FROM (now() - coalesce(OLD.trip_started_at, OLD.accepted_at, now()))) / 3600,
      0
    );
    IF NEW.actual_distance_km > GREATEST(5, v_elapsed_hours * 150) THEN
      RAISE EXCEPTION 'Reported trip distance (% km) is not possible for the trip time.', NEW.actual_distance_km
        USING ERRCODE = '22023';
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

DROP TRIGGER IF EXISTS guard_order_changes ON public.orders;
CREATE TRIGGER guard_order_changes
BEFORE INSERT OR UPDATE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.guard_order_changes();

-- ---------------------------------------------------------------------------
-- 3. Customer cancellation RLS: only open orders (defence in depth; the guard
--    above enforces the same rule and blocks unrelated column changes).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS customers_cancel_own_orders ON public.orders;
CREATE POLICY customers_cancel_own_orders
ON public.orders FOR UPDATE
TO authenticated
USING (
  customer_id = public.current_customer_id()
  AND status IN ('pending', 'accepted')
)
WITH CHECK (
  customer_id = public.current_customer_id()
  AND status = 'cancelled'
  AND cancelled_by = 'customer'
);
