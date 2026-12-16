-- ---------------------------------------------------------------------------
-- Fix: create_delivery_order() still raises "column reference \"status\" is
-- ambiguous" (SQLSTATE 42702) on every call, surfacing to the customer app
-- as an HTTP 400 on the create_delivery_order RPC.
--
-- This is a second, separate occurrence of the same class of bug that
-- migrations/20261214154442_fix-delivery-order-ambiguous-status.sql already
-- fixed in both RETURN QUERY statements. That migration's own comment
-- claims the fix was "deployed live... ahead of this file" -- confirmed
-- true this session (pg_get_functiondef() on live 2Go_taxi shows both
-- RETURN QUERY SELECTs already carry the out_order_id/out_order_number/
-- out_fare_amount/out_status aliases) -- but it missed one more unqualified
-- reference inside the SAME function:
--
--   IF NOT EXISTS (
--     SELECT 1 FROM public.vehicle_classes
--     WHERE vehicle_type = p_vehicle_type AND status = 'active'
--   ) THEN
--
-- `status` here is unqualified. The function's RETURNS TABLE(order_id uuid,
-- order_number integer, fare_amount numeric, status text) declares an OUT
-- parameter named `status`, which is visible as a PL/pgSQL variable
-- throughout the function body. Postgres's plpgsql parser cannot tell
-- whether a bare `status` inside a query means `vehicle_classes.status` or
-- the OUT parameter, and raises 42702 -- exactly the same mechanism the
-- prior fix already diagnosed for the RETURN QUERY statements, just in a
-- third place that fix didn't touch.
--
-- Reproduced in isolation this session, with no production data touched,
-- via a throwaway anonymous block (no table write):
--   DO $$ DECLARE status text; BEGIN
--     PERFORM 1 FROM public.vehicle_classes WHERE vehicle_type = 'rider' AND status = 'active';
--   END; $$;
-- This alone raises the identical error: column reference "status" is ambiguous.
--
-- Fix: give vehicle_classes an alias (vc) and qualify both columns it reads
-- in that WHERE clause. Nothing else in the function changes -- same
-- signature, same RETURNS TABLE, same RETURN QUERY column list/aliases
-- (already correct from the prior fix), same validation order, same
-- INSERT statements, same idempotency/duplicate-key handling, same trigger
-- behavior (order_area_validation_trigger, order_creation_fare_trigger,
-- dispatch_new_order all fire exactly as before -- none of them are
-- touched by this migration). Taxi order creation, fare calculation,
-- service credits, earnings and payment logic are untouched: this
-- function only ever creates Delivery orders and this is its only change.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_delivery_order(
  p_idempotency_key uuid,
  p_pickup_address text,
  p_pickup_lat double precision,
  p_pickup_lng double precision,
  p_dropoff_address text,
  p_dropoff_lat double precision,
  p_dropoff_lng double precision,
  p_vehicle_type text,
  p_payment_method text,
  p_trip_distance_km double precision,
  p_trip_duration_minutes integer,
  p_recipient_name text,
  p_recipient_phone text,
  p_package_note text DEFAULT NULL,
  p_pickup_comment text DEFAULT NULL,
  p_dropoff_comment text DEFAULT NULL,
  p_courier_tier text DEFAULT NULL
)
RETURNS TABLE(order_id uuid, order_number integer, fare_amount numeric, status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_customer_id uuid;
  v_order_id uuid;
BEGIN
  v_customer_id := public.current_customer_id();
  IF v_customer_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated as a customer.' USING ERRCODE = '28000';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'idempotency_key is required.' USING ERRCODE = '22023';
  END IF;

  SELECT o.id INTO v_order_id
  FROM public.delivery_details dd
  JOIN public.orders o ON o.id = dd.order_id
  WHERE dd.idempotency_key = p_idempotency_key
    AND o.customer_id = v_customer_id;

  IF v_order_id IS NOT NULL THEN
    RETURN QUERY
      SELECT o.id AS out_order_id, o.order_number AS out_order_number,
             o.fare_amount AS out_fare_amount, o.status AS out_status
      FROM public.orders o
      WHERE o.id = v_order_id;
    RETURN;
  END IF;

  IF NOT public.payment_method_enabled(p_payment_method) THEN
    RAISE EXCEPTION 'Only cash payments are available right now.' USING ERRCODE = '22023';
  END IF;

  -- Fixed: vehicle_classes now aliased (vc) and both columns qualified --
  -- this was the one remaining unqualified `status` reference.
  IF NOT EXISTS (
    SELECT 1 FROM public.vehicle_classes vc
    WHERE vc.vehicle_type = p_vehicle_type AND vc.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Vehicle class % is not active.', p_vehicle_type USING ERRCODE = '22023';
  END IF;

  IF p_pickup_lat IS NULL OR p_pickup_lng IS NULL THEN
    RAISE EXCEPTION 'Pickup location is required.' USING ERRCODE = '22023';
  END IF;
  IF p_dropoff_lat IS NULL OR p_dropoff_lng IS NULL THEN
    RAISE EXCEPTION 'Drop-off location is required.' USING ERRCODE = '22023';
  END IF;
  IF NOT public.is_within_service_area(p_pickup_lat, p_pickup_lng) THEN
    RAISE EXCEPTION 'Pickup location is outside the service area.' USING ERRCODE = '22023';
  END IF;
  IF NOT public.is_within_service_area(p_dropoff_lat, p_dropoff_lng) THEN
    RAISE EXCEPTION 'Drop-off location is outside the service area.' USING ERRCODE = '22023';
  END IF;

  IF p_trip_distance_km IS NULL OR p_trip_duration_minutes IS NULL THEN
    RAISE EXCEPTION 'trip_distance_km and trip_duration_minutes are required.' USING ERRCODE = '22023';
  END IF;

  IF p_recipient_name IS NULL OR btrim(p_recipient_name) = '' THEN
    RAISE EXCEPTION 'recipient_name is required.' USING ERRCODE = '22023';
  END IF;
  IF p_recipient_phone IS NULL OR btrim(p_recipient_phone) = '' THEN
    RAISE EXCEPTION 'recipient_phone is required.' USING ERRCODE = '22023';
  END IF;

  BEGIN
    INSERT INTO public.orders (
      customer_id, order_type, status, driver_id,
      pickup_address, pickup_lat, pickup_lng,
      dropoff_address, dropoff_lat, dropoff_lng,
      vehicle_type, payment_method,
      trip_distance_km, trip_duration_minutes
    ) VALUES (
      v_customer_id, 'delivery', 'pending', NULL,
      p_pickup_address, p_pickup_lat, p_pickup_lng,
      p_dropoff_address, p_dropoff_lat, p_dropoff_lng,
      p_vehicle_type, p_payment_method,
      p_trip_distance_km, p_trip_duration_minutes
    )
    RETURNING id INTO v_order_id;

    INSERT INTO public.delivery_details (
      order_id, idempotency_key, recipient_name, recipient_phone,
      package_note, pickup_comment, dropoff_comment, courier_tier
    ) VALUES (
      v_order_id, p_idempotency_key, p_recipient_name, p_recipient_phone,
      p_package_note, p_pickup_comment, p_dropoff_comment, p_courier_tier
    );
  EXCEPTION WHEN unique_violation THEN
    SELECT o.id INTO v_order_id
    FROM public.delivery_details dd
    JOIN public.orders o ON o.id = dd.order_id
    WHERE dd.idempotency_key = p_idempotency_key
      AND o.customer_id = v_customer_id;

    IF v_order_id IS NULL THEN
      RAISE EXCEPTION 'This idempotency key has already been used.' USING ERRCODE = '23505';
    END IF;
  END;

  RETURN QUERY
    SELECT o.id AS out_order_id, o.order_number AS out_order_number,
           o.fare_amount AS out_fare_amount, o.status AS out_status
    FROM public.orders o
    WHERE o.id = v_order_id;
END;
$function$;

COMMENT ON FUNCTION public.create_delivery_order(
  uuid, text, double precision, double precision, text, double precision, double precision,
  text, text, double precision, integer, text, text, text, text, text, text
) IS
  'Creates a cargo delivery order (orders.order_type = ''delivery'' + its delivery_details row) atomically, authenticating the caller via current_customer_id(), validating payment method / active vehicle class / pickup+dropoff service-area eligibility, and computing fare only through the existing order_creation_fare_trigger. Idempotent on p_idempotency_key. Triggers the existing dispatch engine automatically via the unchanged dispatch_new_order trigger. RETURN QUERY output columns are aliased (out_order_id / out_order_number / out_fare_amount / out_status) and the vehicle_classes active-check is table-aliased (vc.status) to avoid PL/pgSQL ambiguous-column errors against the identically-named OUT parameters -- matched to the RETURNS TABLE list by position, not by name.';
