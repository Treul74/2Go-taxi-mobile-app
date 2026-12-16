-- Phase 1F: database-side support for the separate admin website --
-- abandoned-trip visibility, case notes, and narrowly-scoped administrative
-- actions (Reports 30-37; this task follows report 37 directly).
--
-- Scope reminder: the admin website is a separate project. Nothing here
-- touches it. This migration only changes the shared InsForge database
-- (2go_remake), in ways the admin site can adopt (see §5 at the bottom for
-- the one behaviour change it needs to know about).
--
-- ---------------------------------------------------------------------------
-- Why: a real, money-moving gap found while inspecting admin authorization.
-- ---------------------------------------------------------------------------
-- admins_manage_orders (existing RLS policy) gives any approved admin
-- unrestricted USING/WITH CHECK (is_admin()) access to public.orders for
-- every command, and guard_order_changes() -- the trigger that otherwise
-- constrains which columns a driver/customer may change per status
-- transition -- explicitly exempts is_admin() and returns immediately
-- (`IF current_user <> 'authenticated' OR public.is_admin() THEN RETURN NEW`).
-- Three columns an admin can already UPDATE directly under existing column
-- grants -- status, actual_distance_km, actual_waiting_minutes -- are exactly
-- the inputs order_completion_trigger (handle_order_completion(), SECURITY
-- DEFINER, ungated by actor) uses to compute fare_amount/service_fee_amount/
-- driver_earnings and to credit the driver's wallet and deduct service
-- credits. So today, any authenticated session with an approved admin row
-- can complete ANY in_progress order with a self-chosen distance via one
-- direct UPDATE, moving real money. This is the same class of problem the
-- order-security-hardening migration (20261209190050) closed for
-- drivers and customers -- it just never extended to the admin bypass path.
-- Fixed in §3 below, with a narrow replacement RPC (§4) for the one
-- legitimate admin need this blocks: completing a trip the driver's app
-- abandoned.

-- ---------------------------------------------------------------------------
-- 1. Abandoned-trip visibility (task §1): a read-only view, not a new table.
--
-- Everything asked for (order id, customer/driver references, current
-- status, last driver activity, abandoned timestamp, cancellation/
-- reassignment history, distance and fare) already exists and is never
-- discarded: orders keeps its own cancelled_by/cancellation_reason/
-- reassignment_count on the live row, and every driver cancellation is kept
-- forever in order_driver_cancellations (report 36 §2.2a: cleared on the
-- orders row at reassignment so the order looks live again, but the history
-- row stays). "Last driver activity" is drivers.last_seen_at (report 36).
-- This view just joins it all in one place so the admin site doesn't have to
-- duplicate that join logic itself, and is pre-filtered so it only shows
-- abandoned-trip-handling rows (abandoned_at set, or cancelled for
-- driver_unresponsive/orphaned_assignment -- see report 36 §2.2), not every
-- order. Runs as its owner (same as every other object in this schema), so
-- it bypasses the underlying tables' RLS the same way the SECURITY DEFINER
-- functions already do -- the inline `is_admin()` filter is what actually
-- restricts it: a non-admin querying this view gets zero rows, not an error.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.admin_abandoned_trips_view AS
SELECT
  o.id,
  o.status,
  o.customer_id,
  o.driver_id,
  o.pickup_address,
  o.dropoff_address,
  o.vehicle_type,
  o.payment_method,
  o.requested_at,
  o.accepted_at,
  o.driver_arrived_at,
  o.trip_started_at,
  o.abandoned_at,
  o.completed_at,
  o.cancelled_at,
  o.cancelled_by,
  o.cancellation_reason,
  o.reassignment_count,
  o.expired_reason,
  o.trip_distance_km AS quoted_distance_km,
  o.actual_distance_km,
  o.telemetry_distance_km,
  o.fare_amount,
  o.service_fee_amount,
  o.driver_earnings,
  c.first_name AS customer_first_name,
  c.last_name AS customer_last_name,
  c.phone_number AS customer_phone,
  d.first_name AS driver_first_name,
  d.last_name AS driver_last_name,
  d.phone_number AS driver_phone,
  d.driver_status,
  d.last_seen_at AS driver_last_seen_at,
  (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'driver_id', odc.driver_id,
      'reason', odc.reason,
      'reassignment_no', odc.reassignment_no,
      'driver_arrived_at', odc.driver_arrived_at,
      'cancelled_at', odc.cancelled_at
    ) ORDER BY odc.reassignment_no), '[]'::jsonb)
    FROM public.order_driver_cancellations odc
    WHERE odc.order_id = o.id
  ) AS cancellation_history
FROM public.orders o
LEFT JOIN public.customers c ON c.id = o.customer_id
LEFT JOIN public.drivers d ON d.id = o.driver_id
WHERE public.is_admin()
  AND (
    o.abandoned_at IS NOT NULL
    OR o.cancellation_reason IN ('driver_unresponsive', 'orphaned_assignment')
  );

REVOKE ALL ON public.admin_abandoned_trips_view FROM PUBLIC, anon;
GRANT SELECT ON public.admin_abandoned_trips_view TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. Administrative case notes and review actions (task §2): extend the
--    existing audit_logs table (action_type, description, performed_by,
--    target_type, target_id, created_at already cover administrator
--    identity/action/reason/timestamp/reference) rather than duplicating it.
--    Two new nullable columns add "previous and resulting order state" --
--    the one thing it didn't carry. Purely additive: existing inserts/
--    selects from the admin website are unaffected.
-- ---------------------------------------------------------------------------
ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS previous_state jsonb,
  ADD COLUMN IF NOT EXISTS resulting_state jsonb;

COMMENT ON COLUMN public.audit_logs.previous_state IS
  'Snapshot of the affected row before an administrative action, where applicable (e.g. an order row before admin_force_cancel_order()/admin_complete_abandoned_trip()). NULL for a plain case note with no state change.';
COMMENT ON COLUMN public.audit_logs.resulting_state IS
  'Snapshot of the affected row after an administrative action. NULL for a plain case note with no state change.';

-- A plain case note with no order mutation needs no new function: the admin
-- website can already INSERT into audit_logs directly (admins_write_audit_logs,
-- existing policy, unchanged) with target_type='order', target_id=<order id>,
-- action_type/description for the note, and now previous_state/resulting_state
-- when relevant.

-- ---------------------------------------------------------------------------
-- 3. Close the admin bypass (task §3): block the one direct-UPDATE path that
--    lets an admin-role session move real money, without touching the
--    broader admins_manage_orders policy (which the admin site may rely on
--    for everything else -- renaming/removing it is exactly the kind of
--    unproven, uncoordinated change the task says not to make).
--
--    Runs for ANY authenticated UPDATE, admin or not -- but a non-admin
--    driver/customer UPDATE is already fully constrained by
--    guard_order_changes() (20261209190050), which never allows a direct
--    in_progress -> completed transition with an attacker-chosen distance in
--    the first place (it overwrites actual_distance_km from server telemetry
--    -- see 20261210130000). This trigger only ever has an effect on the
--    admin bypass path guard_order_changes() leaves open. True server-side
--    code (SECURITY DEFINER functions, current_user is the function owner,
--    not 'authenticated') is unaffected, same discriminator used everywhere
--    else in this schema.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_admin_financial_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'authenticated' OR NOT public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'in_progress' AND NEW.status = 'completed' THEN
    RAISE EXCEPTION 'Admins cannot complete a trip by direct update. Use admin_complete_abandoned_trip(), which derives the distance from server telemetry instead of taking one as input.'
      USING ERRCODE = '42501';
  END IF;

  -- Defense in depth: most of these already have no column grant to
  -- authenticated at all (fare_amount, service_fee_amount, driver_earnings,
  -- base_fare, distance_fare_amount, time_fare_amount, waiting_fare_amount,
  -- vehicle_multiplier, surcharge_multiplier, service_fee_pct -- confirmed
  -- against backend/db/baseline/20261209_2go-remake-public-schema.sql), so
  -- Postgres already refuses those before this trigger runs. actual_distance_km,
  -- actual_waiting_minutes and the telemetry columns do have a grant (drivers
  -- need it for the legitimate completion/telemetry path), so they are
  -- checked explicitly here for the admin actor.
  IF NEW.actual_distance_km IS DISTINCT FROM OLD.actual_distance_km
     OR NEW.actual_waiting_minutes IS DISTINCT FROM OLD.actual_waiting_minutes
     OR NEW.telemetry_distance_km IS DISTINCT FROM OLD.telemetry_distance_km
     OR NEW.last_telemetry_lat IS DISTINCT FROM OLD.last_telemetry_lat
     OR NEW.last_telemetry_lng IS DISTINCT FROM OLD.last_telemetry_lng
     OR NEW.last_telemetry_accuracy_m IS DISTINCT FROM OLD.last_telemetry_accuracy_m
     OR NEW.last_telemetry_at IS DISTINCT FROM OLD.last_telemetry_at
  THEN
    RAISE EXCEPTION 'Trip distance fields are server-computed and cannot be changed directly, including by admin UPDATE.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_admin_financial_integrity ON public.orders;
CREATE TRIGGER guard_admin_financial_integrity
BEFORE UPDATE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.guard_admin_financial_integrity();

-- ---------------------------------------------------------------------------
-- 4. Narrowly-scoped administrative RPCs (task §3) -- the two concrete
--    actions an admin legitimately needs for a problematic/abandoned order,
--    each: requires an approved admin, re-validates the order's state under
--    a row lock, performs exactly one well-defined change, and logs a
--    before/after audit_logs row. Neither takes a distance, a fare, or any
--    other financial figure as a parameter -- there is nothing for an admin
--    (or a compromised admin session) to inflate.
-- ---------------------------------------------------------------------------

-- Allows: pending, accepted, in_progress -- not already completed/cancelled.
-- No fare is charged (status becomes 'cancelled', never 'completed', so
-- order_completion_trigger never runs) -- the conservative, never-overcharge
-- choice for a problematic order an admin decides to close out. Does not
-- touch order_driver_cancellations (that table's semantics are specifically
-- "the assigned driver cancelled"; this is an admin action, not that).
CREATE OR REPLACE FUNCTION public.admin_force_cancel_order(p_order_id uuid, p_note text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
  v_before jsonb;
  v_after jsonb;
BEGIN
  IF NOT public.is_admin() THEN
    RETURN 'NOT_ADMIN';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_order.status NOT IN ('pending', 'accepted', 'in_progress') THEN
    RETURN 'NOT_ELIGIBLE';
  END IF;

  v_before := to_jsonb(v_order);

  UPDATE public.orders
  SET status = 'cancelled',
      cancelled_by = 'admin',
      cancellation_reason = 'admin_override',
      cancelled_at = now()
  WHERE id = p_order_id;

  SELECT to_jsonb(o.*) INTO v_after FROM public.orders o WHERE o.id = p_order_id;

  INSERT INTO public.audit_logs (
    action_type, description, performed_by, target_type, target_id, previous_state, resulting_state
  ) VALUES (
    'admin_force_cancel_order', p_note, (SELECT auth.uid()), 'order', p_order_id, v_before, v_after
  );

  RETURN 'OK';
END;
$$;

-- Only for the exact case this task is about: an in_progress trip the
-- abandoned-trip sweep has already flagged (abandoned_at IS NOT NULL --
-- report 36 §2.2c), not any arbitrary in_progress order. The distance comes
-- from telemetry_distance_km -- the same server-accumulated, validated total
-- the driver's own completion path now uses (20261210130000) -- never from
-- an admin-supplied figure. Waiting time is derived the same way
-- guard_order_changes() already bounds it. order_completion_trigger then
-- runs exactly as it would for a normal driver completion: fare computed,
-- service fee deducted, driver credited.
CREATE OR REPLACE FUNCTION public.admin_complete_abandoned_trip(p_order_id uuid, p_note text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
  v_before jsonb;
  v_after jsonb;
  v_distance_km double precision;
  v_waiting_minutes numeric;
BEGIN
  IF NOT public.is_admin() THEN
    RETURN 'NOT_ADMIN';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_order.status <> 'in_progress' OR v_order.abandoned_at IS NULL THEN
    RETURN 'NOT_ELIGIBLE';
  END IF;

  v_before := to_jsonb(v_order);

  v_distance_km := coalesce(v_order.telemetry_distance_km, 0);
  v_waiting_minutes := CASE
    WHEN v_order.driver_arrived_at IS NOT NULL AND v_order.trip_started_at IS NOT NULL
      THEN ceil(GREATEST(EXTRACT(EPOCH FROM (v_order.trip_started_at - v_order.driver_arrived_at)), 0) / 60)
    ELSE 0
  END;

  UPDATE public.orders
  SET status = 'completed',
      actual_distance_km = v_distance_km,
      actual_waiting_minutes = v_waiting_minutes,
      completed_at = now()
  WHERE id = p_order_id;

  SELECT to_jsonb(o.*) INTO v_after FROM public.orders o WHERE o.id = p_order_id;

  INSERT INTO public.audit_logs (
    action_type, description, performed_by, target_type, target_id, previous_state, resulting_state
  ) VALUES (
    'admin_complete_abandoned_trip', p_note, (SELECT auth.uid()), 'order', p_order_id, v_before, v_after
  );

  RETURN 'OK';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_force_cancel_order(uuid, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.admin_complete_abandoned_trip(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_force_cancel_order(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_complete_abandoned_trip(uuid, text) TO authenticated;
-- Both re-check is_admin() internally and return 'NOT_ADMIN' rather than
-- relying on the grant alone -- same style as the rest of this schema's RPCs
-- (e.g. accept_dispatch_offer_core returning 'NOT_DRIVER').

-- ---------------------------------------------------------------------------
-- 5. New constraint values these functions need (additive).
-- ---------------------------------------------------------------------------
-- 'driver' was added by 20261210090000; carried forward here, not dropped.
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_cancelled_by_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_cancelled_by_check
  CHECK (cancelled_by IS NULL OR cancelled_by IN ('customer', 'driver', 'system', 'admin'));

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_cancellation_reason_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_cancellation_reason_check
  CHECK (cancellation_reason IS NULL OR cancellation_reason IN (
    'driver_too_far', 'changed_mind', 'payment_failure', 'wait_time', 'other',
    'changed_plans', 'long_wait', 'wrong_location', 'found_alternative', 'price_too_high',
    'customer_no_show', 'customer_unreachable', 'customer_asked_to_cancel',
    'pickup_unreachable', 'vehicle_problem', 'safety_concern', 'emergency',
    'driver_unresponsive', 'orphaned_assignment', 'admin_override'
  ));
