-- ---------------------------------------------------------------------------
-- Delivery order creation: idempotency key + create_delivery_order()
--
-- Builds the actual backend operation for creating a cargo delivery order,
-- on top of the schema from migrations/20261213120000_delivery-order-type-
-- and-details.sql (orders.order_type, delivery_details, RLS, the three
-- delivery policies -- none of that is recreated or altered here).
--
-- 1. delivery_details.idempotency_key (new column + unique constraint).
-- 2. create_delivery_order() -- a single SECURITY DEFINER entry point the
--    customer app calls instead of inserting into orders directly.
--
-- Why a SECURITY DEFINER function, and what that changes
-- --------------------------------------------------------------------------
-- Taxi orders today are created by the authenticated client inserting into
-- orders directly; guard_order_changes() and guard_order_insert_dispatch_
-- fields() stamp/reset the row because they see current_user = 'authenticated'.
-- Both functions open with:
--     IF current_user <> 'authenticated' OR public.is_admin() THEN RETURN NEW; END IF;
-- A SECURITY DEFINER function executes as its owner, so current_user is the
-- owner, not 'authenticated' -- both triggers see that and return NEW
-- unchanged for every insert this function makes. Concretely, that means:
--   - guard_order_changes() will NOT reset status/driver_id/timestamps or
--     normalize order_type for this path -- create_delivery_order() sets
--     status/driver_id explicitly itself and leaves the rest (requested_at,
--     created_at, updated_at, expires_at) to the orders table's own column
--     defaults, which already produce the same values guard_order_changes
--     would have stamped for a client insert.
--   - guard_order_insert_dispatch_fields() will NOT enforce payment_method_
--     enabled() for this path -- create_delivery_order() calls that same
--     shared validator itself before inserting (requirement: "Support cash
--     using the existing payment validation").
-- Two triggers are NOT actor-gated and so still run unconditionally for
-- this insert exactly as for a direct client insert:
--   - order_area_validation_trigger (validate_order_service_area) re-checks
--     pickup is inside an active service area.
--   - order_creation_fare_trigger (handle_order_creation_fare) computes
--     base_fare/distance_fare_amount/time_fare_amount/waiting_fare_amount/
--     vehicle_multiplier/surcharge_multiplier/fare_amount via
--     calculate_fare_breakdown() against vehicle_classes -- the one and
--     only server-side fare path in the app. create_delivery_order() never
--     reads or writes a client-supplied fare; it only supplies the route's
--     physical distance/duration (the same input the Taxi client already
--     sends today), exactly like every existing order.
--   - dispatch_new_order (AFTER INSERT, unconditional) then calls the
--     existing dispatch_next() for the new row inside the same transaction
--     -- the existing sequential dispatch engine is reused unchanged; no
--     second dispatch path is introduced.
--
-- guard_order_changes() itself is intentionally NOT touched by this
-- migration (per the prior audit's own finding: it already accepts
-- order_type on insertion via the column's DEFAULT 'ride' NOT NULL and the
-- orders_order_type_check CHECK constraint, and it already makes order_type
-- immutable after insertion because no v_allowed array in the UPDATE branch
-- lists it). create_delivery_order() sets order_type := 'delivery' as a
-- hardcoded literal, never from a client parameter, so no additional
-- defensive validation is needed for this path either.
--
-- Driver contact-detail exposure: no change was needed. The existing
-- drivers_select_assigned_delivery_details policy only lets a driver read a
-- delivery_details row once orders.driver_id = their own id. A freshly
-- created order always has driver_id = NULL, so recipient_name/
-- recipient_phone stay invisible to every driver until the dispatch engine
-- actually assigns one.
--
-- Scheduled delivery: orders has no scheduled-pickup column at all (Taxi
-- has none either), so there is no existing "dispatch later" mechanism to
-- hook into. create_delivery_order() supports ASAP creation only -- dispatch
-- always fires immediately via dispatch_new_order, the same as every order
-- today. The customer app's Express-delivery schedule-tier UI (audit 54)
-- is unrelated static client-side pricing and is not wired to this function.
-- ---------------------------------------------------------------------------

-- 1. Idempotency key -----------------------------------------------------
ALTER TABLE public.delivery_details
  ADD COLUMN IF NOT EXISTS idempotency_key uuid;

COMMENT ON COLUMN public.delivery_details.idempotency_key IS
  'Client-generated key supplied once per create_delivery_order() call. A retry with the same key returns the original order instead of creating a second one. Unique across all delivery orders.';

ALTER TABLE public.delivery_details
  DROP CONSTRAINT IF EXISTS delivery_details_idempotency_key_key;

ALTER TABLE public.delivery_details
  ADD CONSTRAINT delivery_details_idempotency_key_key UNIQUE (idempotency_key);

-- 2. create_delivery_order() ----------------------------------------------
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
  -- Authenticate via the existing session helper (requirement 2). Returns
  -- NULL for anon or for an auth session with no matching customers row.
  v_customer_id := public.current_customer_id();
  IF v_customer_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated as a customer.' USING ERRCODE = '28000';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'idempotency_key is required.' USING ERRCODE = '22023';
  END IF;

  -- Duplicate protection: a retry with the same key, by the same customer,
  -- returns the order already created for it. No new row is inserted.
  SELECT o.id INTO v_order_id
  FROM public.delivery_details dd
  JOIN public.orders o ON o.id = dd.order_id
  WHERE dd.idempotency_key = p_idempotency_key
    AND o.customer_id = v_customer_id;

  IF v_order_id IS NOT NULL THEN
    RETURN QUERY
      SELECT o.id, o.order_number, o.fare_amount, o.status
      FROM public.orders o
      WHERE o.id = v_order_id;
    RETURN;
  END IF;

  -- Payment validation, reusing the exact existing shared validator
  -- (requirement 5). guard_order_insert_dispatch_fields() would normally
  -- enforce this but does not run for a SECURITY DEFINER caller, so it is
  -- called directly here instead of being duplicated.
  IF NOT public.payment_method_enabled(p_payment_method) THEN
    RAISE EXCEPTION 'Only cash payments are available right now.' USING ERRCODE = '22023';
  END IF;

  -- Active vehicle class only (requirement 4). Inactive classes (tricycle,
  -- truck) are never auto-activated -- they simply stay unusable here
  -- exactly as they already are for Taxi.
  IF NOT EXISTS (
    SELECT 1 FROM public.vehicle_classes
    WHERE vehicle_type = p_vehicle_type AND status = 'active'
  ) THEN
    RAISE EXCEPTION 'Vehicle class % is not active.', p_vehicle_type USING ERRCODE = '22023';
  END IF;

  -- Pickup, destination and service-area eligibility (requirement 3).
  -- order_area_validation_trigger re-checks pickup unconditionally below
  -- as a backstop; dropoff has no other check anywhere in the schema, so
  -- it is validated here explicitly, reusing the same helper.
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

  -- Atomic insert (requirement 9): both rows are created inside one
  -- subtransaction. If the delivery_details insert fails for any reason
  -- (including a concurrent duplicate idempotency_key), the orders insert
  -- just above it is rolled back with it -- no orphan order is left behind.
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
    -- A concurrent call with the identical key won the race. Converge on
    -- its result instead of leaving this caller with a bare error.
    SELECT o.id INTO v_order_id
    FROM public.delivery_details dd
    JOIN public.orders o ON o.id = dd.order_id
    WHERE dd.idempotency_key = p_idempotency_key
      AND o.customer_id = v_customer_id;

    IF v_order_id IS NULL THEN
      RAISE EXCEPTION 'This idempotency key has already been used.' USING ERRCODE = '23505';
    END IF;
  END;

  -- dispatch_new_order (AFTER INSERT, unconditional on orders) has already
  -- run inside this same transaction and called the existing dispatch_next()
  -- for v_order_id (requirement 10) -- the one sequential dispatch engine,
  -- unchanged. Nothing further to trigger here.

  RETURN QUERY
    SELECT o.id, o.order_number, o.fare_amount, o.status
    FROM public.orders o
    WHERE o.id = v_order_id;
END;
$function$;

COMMENT ON FUNCTION public.create_delivery_order(
  uuid, text, double precision, double precision, text, double precision, double precision,
  text, text, double precision, integer, text, text, text, text, text, text
) IS
  'Creates a cargo delivery order (orders.order_type = ''delivery'' + its delivery_details row) atomically, authenticating the caller via current_customer_id(), validating payment method / active vehicle class / pickup+dropoff service-area eligibility, and computing fare only through the existing order_creation_fare_trigger. Idempotent on p_idempotency_key. Triggers the existing dispatch engine automatically via the unchanged dispatch_new_order trigger.';

REVOKE ALL ON FUNCTION public.create_delivery_order(
  uuid, text, double precision, double precision, text, double precision, double precision,
  text, text, double precision, integer, text, text, text, text, text, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.create_delivery_order(
  uuid, text, double precision, double precision, text, double precision, double precision,
  text, text, double precision, integer, text, text, text, text, text, text
) TO authenticated;
