-- ---------------------------------------------------------------------------
-- Fix: create_delivery_order() raised "column reference \"status\" is
-- ambiguous" (SQLSTATE 42702) on every call, surfacing to the customer app
-- as an HTTP 400 with no usable message (the text didn't match any of
-- deliveryOrders.ts's KNOWN_ERROR_MESSAGES patterns, since it's a raw
-- Postgres/PL-pgSQL error, not one of the function's own RAISE EXCEPTIONs).
--
-- Root cause: the function's RETURNS TABLE(order_id uuid, order_number
-- integer, fare_amount numeric, status text) declares OUT parameters whose
-- names exactly match three of the `orders` columns the function selects
-- (order_number, fare_amount, status). PL/pgSQL's RETURN QUERY resolves the
-- query's column references against those OUT parameters differently than a
-- plain `SELECT ... INTO` does (confirmed by reproducing a plain SELECT INTO
-- with the same qualified references and identically-named local variables
-- without error), and raises "ambiguous" for the colliding names even though
-- they are table-qualified (o.status, o.order_number, o.fare_amount).
--
-- Fix: alias the SELECT list in both RETURN QUERY statements to names that
-- don't collide with the OUT parameters or any declared variable
-- (out_order_id / out_order_number / out_fare_amount / out_status).
-- RETURN QUERY matches the function's output columns by position, not by
-- name, so this does not change the client-visible result shape at all --
-- deliveryOrders.ts's CreateDeliveryOrderRow still reads order_id,
-- order_number, fare_amount, status exactly as before.
--
-- No other part of the function changes. Deployed live via `db query`
-- ahead of this file (the remote migration ledger was already out of sync
-- with the applied schema -- `db migrations list` reports "No database
-- migrations found" despite 60+ local migration files already being live --
-- so this file is a historical record of the fix, not something `db
-- migrations up` should (re)apply blind). See audit_reports/ for the full
-- diagnosis.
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

  IF NOT EXISTS (
    SELECT 1 FROM public.vehicle_classes
    WHERE vehicle_type = p_vehicle_type AND status = 'active'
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
  'Creates a cargo delivery order (orders.order_type = ''delivery'' + its delivery_details row) atomically, authenticating the caller via current_customer_id(), validating payment method / active vehicle class / pickup+dropoff service-area eligibility, and computing fare only through the existing order_creation_fare_trigger. Idempotent on p_idempotency_key. Triggers the existing dispatch engine automatically via the unchanged dispatch_new_order trigger. RETURN QUERY output columns are aliased (out_order_id / out_order_number / out_fare_amount / out_status) to avoid a PL/pgSQL ambiguous-column error against the identically-named OUT parameters -- matched to the RETURNS TABLE list by position, not by name.';
