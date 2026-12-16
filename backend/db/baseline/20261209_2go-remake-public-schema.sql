-- Reference snapshot of the live 2go_remake public schema at the migration baseline (09-12-2026).
-- Source: pg_dump of 2go_Taxi taken 08-12-2026 (public schema, no row data), restored into 2go_remake,
-- followed by 20261209210000_fix-critical-account-privilege-escalation.sql.
-- NOT a migration and never executed: it documents what migrations/20261209185938_baseline-2go-remake.sql asserts.


-- FUNCTION: add_service_credits(uuid, numeric, uuid, text)

CREATE FUNCTION public.add_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text) RETURNS numeric
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_new_balance numeric;
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero for adding service credits';
  END IF;

  -- Atomically update the correct balance
  UPDATE public.drivers
  SET service_credit_balance = service_credit_balance + p_amount
  WHERE id = p_driver_id
  RETURNING service_credit_balance INTO v_new_balance;

  -- Insert the corresponding ledger transaction
  INSERT INTO public.service_credit_transactions (driver_id, order_id, type, amount, balance_after)
  VALUES (p_driver_id, p_order_id, p_type, p_amount, v_new_balance);

  RETURN v_new_balance;
END;
$$;


ALTER FUNCTION public.add_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text) OWNER TO project_admin;

-- FUNCTION: calculate_fare(text, numeric, numeric, timestamp with time zone, numeric)

CREATE FUNCTION public.calculate_fare(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric DEFAULT 0) RETURNS numeric
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  SELECT total FROM public.calculate_fare_breakdown(
    p_vehicle_type, p_distance_km, p_duration_minutes, p_at_timestamp, p_waiting_minutes
  );
$$;


ALTER FUNCTION public.calculate_fare(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric) OWNER TO project_admin;

-- FUNCTION: calculate_fare_breakdown(text, numeric, numeric, timestamp with time zone, numeric)

CREATE FUNCTION public.calculate_fare_breakdown(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric DEFAULT 0) RETURNS TABLE(base_fare numeric, distance_fare numeric, time_fare numeric, waiting_fare numeric, subtotal numeric, vehicle_multiplier numeric, surcharge_multiplier numeric, min_fare numeric, total numeric)
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $$
DECLARE
  v_config public.vehicle_classes%ROWTYPE;
  v_distance_fare NUMERIC;
  v_time_fare NUMERIC;
  v_waiting_fare NUMERIC;
  v_subtotal NUMERIC;
  v_local_time TIMESTAMP;
  v_hour INT;
  v_isodow INT;
  v_surcharge_multiplier NUMERIC;
BEGIN
  SELECT * INTO v_config FROM public.vehicle_classes
  WHERE vehicle_type = p_vehicle_type AND status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active vehicle_classes row for vehicle_type %', p_vehicle_type;
  END IF;

  v_distance_fare := p_distance_km * v_config.per_km;
  v_time_fare := p_duration_minutes * v_config.per_minute;
  v_waiting_fare := p_waiting_minutes * v_config.per_minute_waiting;
  v_subtotal := v_config.base_fare + v_distance_fare + v_time_fare + v_waiting_fare;

  v_local_time := p_at_timestamp AT TIME ZONE 'Africa/Lusaka';
  v_hour := EXTRACT(HOUR FROM v_local_time)::INT;
  v_isodow := EXTRACT(ISODOW FROM v_local_time)::INT; -- 1=Monday .. 7=Sunday

  IF v_hour >= 22 OR v_hour < 5 THEN
    v_surcharge_multiplier := v_config.night_rate_multiplier;
  ELSIF v_isodow BETWEEN 1 AND 5
        AND ((v_hour >= 7 AND v_hour < 9) OR (v_hour >= 17 AND v_hour < 19)) THEN
    v_surcharge_multiplier := v_config.peak_multiplier;
  ELSE
    v_surcharge_multiplier := 1.0;
  END IF;

  RETURN QUERY SELECT
    ROUND(v_config.base_fare, 2),
    ROUND(v_distance_fare, 2),
    ROUND(v_time_fare, 2),
    ROUND(v_waiting_fare, 2),
    ROUND(v_subtotal, 2),
    v_config.vehicle_multiplier,
    v_surcharge_multiplier,
    ROUND(v_config.min_fare, 2),
    ROUND(v_config.vehicle_multiplier * v_surcharge_multiplier * GREATEST(v_subtotal, v_config.min_fare), 2);
END;
$$;


ALTER FUNCTION public.calculate_fare_breakdown(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric) OWNER TO project_admin;

-- FUNCTION: create_driver_risk_score()

CREATE FUNCTION public.create_driver_risk_score() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  INSERT INTO public.driver_risk_scores (driver_id)
  VALUES (NEW.id)
  ON CONFLICT (driver_id) DO NOTHING;
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.create_driver_risk_score() OWNER TO project_admin;

-- FUNCTION: current_customer_id()

CREATE FUNCTION public.current_customer_id() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT id FROM public.customers WHERE auth_id = (SELECT auth.uid());
$$;


ALTER FUNCTION public.current_customer_id() OWNER TO project_admin;

-- FUNCTION: current_driver_id()

CREATE FUNCTION public.current_driver_id() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT id FROM public.drivers WHERE auth_id = (SELECT auth.uid());
$$;


ALTER FUNCTION public.current_driver_id() OWNER TO project_admin;

-- FUNCTION: deduct_service_credits(uuid, numeric, uuid, text)

CREATE FUNCTION public.deduct_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text) RETURNS numeric
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_new_balance numeric;
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero for deducting service credits';
  END IF;

  -- Atomically update the correct balance
  UPDATE public.drivers
  SET service_credit_balance = service_credit_balance - p_amount
  WHERE id = p_driver_id
  RETURNING service_credit_balance INTO v_new_balance;

  -- Insert the corresponding ledger transaction (negative amount for deduction)
  INSERT INTO public.service_credit_transactions (driver_id, order_id, type, amount, balance_after)
  VALUES (p_driver_id, p_order_id, p_type, -p_amount, v_new_balance);

  RETURN v_new_balance;
END;
$$;


ALTER FUNCTION public.deduct_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text) OWNER TO project_admin;

-- FUNCTION: get_minimum_service_credit_balance()

CREATE FUNCTION public.get_minimum_service_credit_balance() RETURNS numeric
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT 500.00::numeric;
$$;


ALTER FUNCTION public.get_minimum_service_credit_balance() OWNER TO project_admin;

-- FUNCTION: guard_admins_self_update()

CREATE FUNCTION public.guard_admins_self_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF is_manager(auth.uid()) THEN
    RETURN NEW;
  END IF;

  IF NEW.full_name IS DISTINCT FROM OLD.full_name
    OR NEW.email IS DISTINCT FROM OLD.email
    OR NEW.role IS DISTINCT FROM OLD.role
    OR NEW.province IS DISTINCT FROM OLD.province
    OR NEW.district IS DISTINCT FROM OLD.district
    OR NEW.account_status IS DISTINCT FROM OLD.account_status
  THEN
    RAISE EXCEPTION 'Only a manager can change this field.';
  END IF;

  RETURN NEW;
END;
$$;


ALTER FUNCTION public.guard_admins_self_update() OWNER TO project_admin;

-- FUNCTION: handle_new_rating()

CREATE FUNCTION public.handle_new_rating() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NEW.rated_by = 'driver' THEN
    UPDATE public.customers
    SET rating = round(((COALESCE(rating, 0) * total_ratings) + NEW.rating) / (total_ratings + 1), 2),
        total_ratings = total_ratings + 1
    WHERE id = NEW.customer_id;
  ELSE
    UPDATE public.drivers
    SET rating = round(((COALESCE(rating, 0) * total_ratings) + NEW.rating) / (total_ratings + 1), 2),
        total_ratings = total_ratings + 1
    WHERE id = NEW.driver_id;
  END IF;
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.handle_new_rating() OWNER TO project_admin;

-- FUNCTION: handle_order_acceptance()

CREATE FUNCTION public.handle_order_acceptance() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_commission_pct NUMERIC;
  v_fee NUMERIC;
  v_credit_balance NUMERIC;
  v_min_balance NUMERIC;
BEGIN
  IF OLD.status = 'pending' AND NEW.status = 'accepted' THEN
    -- 1. Read configured minimum balance
    v_min_balance := public.get_minimum_service_credit_balance();
    
    -- 2. Read driver's current service credit balance, locking the row to ensure
    -- concurrent acceptance attempts evaluate against the most strictly serialized state.
    SELECT service_credit_balance INTO v_credit_balance
    FROM public.drivers
    WHERE id = NEW.driver_id
    FOR UPDATE;

    -- 3. Enforce the minimum balance
    IF v_credit_balance < v_min_balance THEN
      RAISE EXCEPTION 'Insufficient service credits to accept ride. Minimum required: %', v_min_balance;
    END IF;

    -- 4. Look up commission percentage
    SELECT platform_commission_pct INTO v_commission_pct
    FROM public.vehicle_classes
    WHERE vehicle_type = NEW.vehicle_type AND status = 'active';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No active vehicle_classes row for vehicle_type %', NEW.vehicle_type;
    END IF;

    -- 5. Stamp the order with the estimated fee and percentage for future completion use
    v_fee := round(NEW.fare_amount * (v_commission_pct / 100), 2);
    NEW.service_fee_pct := v_commission_pct;
    NEW.service_fee_amount := v_fee;

    -- NOTE: We explicitly DO NOT deduct the estimated fee from the wallet anymore.
    -- The exact fee will be deducted from service_credit_balance ONLY upon trip completion.
  END IF;
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.handle_order_acceptance() OWNER TO project_admin;

-- FUNCTION: handle_order_completion()

CREATE FUNCTION public.handle_order_completion() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_duration_minutes NUMERIC;
  v_breakdown RECORD;
BEGIN
  IF OLD.status = 'in_progress' AND NEW.status = 'completed' THEN
    IF NEW.actual_distance_km IS NULL OR NEW.actual_waiting_minutes IS NULL THEN
      RAISE EXCEPTION 'actual_distance_km and actual_waiting_minutes are required to complete a trip';
    END IF;

    NEW.completed_at := now();
    v_duration_minutes := GREATEST(
      0,
      EXTRACT(EPOCH FROM (NEW.completed_at - NEW.trip_started_at)) / 60
    );

    SELECT * INTO v_breakdown
    FROM public.calculate_fare_breakdown(
      NEW.vehicle_type, NEW.actual_distance_km::numeric, v_duration_minutes, NEW.actual_waiting_minutes
    );

    NEW.base_fare := v_breakdown.base_fare;
    NEW.distance_fare_amount := v_breakdown.distance_fare;
    NEW.time_fare_amount := v_breakdown.time_fare;
    NEW.waiting_fare_amount := v_breakdown.waiting_fare;
    NEW.vehicle_multiplier := v_breakdown.vehicle_multiplier;
    NEW.fare_amount := v_breakdown.total;

    -- Calculate the final authoritative service fee
    NEW.service_fee_amount := round(NEW.fare_amount * (NEW.service_fee_pct / 100), 2);
    NEW.driver_earnings := NEW.fare_amount - NEW.service_fee_amount;

    -- Deduct ONLY the final service fee from the service_credit_balance
    IF NEW.service_fee_amount > 0 THEN
      PERFORM public.deduct_service_credits(NEW.driver_id, NEW.service_fee_amount, NEW.id, 'service_fee');
    END IF;

    -- Handle Driver Earnings based on payment method
    -- Driver-collected payments (cash) do not increase the platform's earnings balance.
    -- Platform-collected payments (card, airtel_money, mtn_money) must be credited to the driver.
    IF NEW.payment_method IN ('card', 'airtel_money', 'mtn_money') THEN
      IF NEW.driver_earnings > 0 THEN
        PERFORM public.add_driver_earnings(NEW.driver_id, NEW.driver_earnings, NEW.id, 'trip_earning');
      END IF;
    END IF;

    -- Update statistics
    -- FIXED: Use NEW.driver_earnings (NET) instead of NEW.fare_amount (GROSS)
    UPDATE public.drivers
    SET total_earnings = total_earnings + NEW.driver_earnings,
        total_completed_rides = total_completed_rides + 1
    WHERE id = NEW.driver_id;
  END IF;
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.handle_order_completion() OWNER TO project_admin;

-- FUNCTION: handle_order_creation_fare()

CREATE FUNCTION public.handle_order_creation_fare() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_breakdown RECORD;
BEGIN
  IF NEW.trip_distance_km IS NULL OR NEW.trip_duration_minutes IS NULL THEN
    RAISE EXCEPTION 'trip_distance_km and trip_duration_minutes are required to create an order';
  END IF;

  SELECT * INTO v_breakdown
  FROM public.calculate_fare_breakdown(
    NEW.vehicle_type, NEW.trip_distance_km::numeric, NEW.trip_duration_minutes::numeric,
    NEW.requested_at, 0
  );

  NEW.base_fare := v_breakdown.base_fare;
  NEW.distance_fare_amount := v_breakdown.distance_fare;
  NEW.time_fare_amount := v_breakdown.time_fare;
  NEW.waiting_fare_amount := v_breakdown.waiting_fare;
  NEW.vehicle_multiplier := v_breakdown.vehicle_multiplier;
  NEW.surcharge_multiplier := v_breakdown.surcharge_multiplier;
  NEW.fare_amount := v_breakdown.total;

  RETURN NEW;
END;
$$;


ALTER FUNCTION public.handle_order_creation_fare() OWNER TO project_admin;

-- FUNCTION: is_admin()

CREATE FUNCTION public.is_admin() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.admins
    WHERE auth_id = auth.uid()
  );
$$;


ALTER FUNCTION public.is_admin() OWNER TO project_admin;

-- FUNCTION: is_approved_driver()

CREATE FUNCTION public.is_approved_driver() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.drivers
    WHERE auth_id = (SELECT auth.uid()) AND account_status = 'approved'
  );
$$;


ALTER FUNCTION public.is_approved_driver() OWNER TO project_admin;

-- FUNCTION: is_manager(uuid)

CREATE FUNCTION public.is_manager(uid uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM admins
    WHERE auth_id = uid
      AND account_status = 'approved'
      AND role IS NOT NULL
  );
$$;


ALTER FUNCTION public.is_manager(uid uuid) OWNER TO project_admin;

-- FUNCTION: is_within_service_area(double precision, double precision)

CREATE FUNCTION public.is_within_service_area(p_lat double precision, p_lng double precision) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_area RECORD;
  v_ring JSONB;
  v_n INT;
  v_inside BOOLEAN;
  v_xi DOUBLE PRECISION;
  v_yi DOUBLE PRECISION;
  v_xj DOUBLE PRECISION;
  v_yj DOUBLE PRECISION;
  i INT;
  j INT;
  v_distance_m DOUBLE PRECISION;
  v_earth_radius_m CONSTANT DOUBLE PRECISION := 6371000;
BEGIN
  FOR v_area IN
    SELECT * FROM public.service_areas WHERE status = 'active'
  LOOP
    IF v_area.area_type = 'radius' THEN
      IF v_area.center_lat IS NULL OR v_area.center_lng IS NULL
         OR v_area.radius_meters IS NULL THEN
        CONTINUE;
      END IF;

      -- Haversine great-circle distance between (p_lat,p_lng) and
      -- (center_lat,center_lng), in meters.
      v_distance_m := 2 * v_earth_radius_m * asin(sqrt(
        power(sin(radians(p_lat - v_area.center_lat) / 2), 2) +
        cos(radians(v_area.center_lat)) * cos(radians(p_lat)) *
        power(sin(radians(p_lng - v_area.center_lng) / 2), 2)
      ));

      IF v_distance_m <= v_area.radius_meters THEN
        RETURN TRUE;
      END IF;

    ELSIF v_area.area_type = 'polygon' THEN
      IF v_area.polygon_coordinates IS NULL THEN
        CONTINUE;
      END IF;

      -- GeoJSON Polygon: coordinates -> [ring] -> [point] -> [lng, lat].
      -- Exterior ring only (index 0); interior rings (holes) are not
      -- supported since no current row has them.
      v_ring := v_area.polygon_coordinates -> 'coordinates' -> 0;
      IF v_ring IS NULL THEN
        CONTINUE;
      END IF;

      v_n := jsonb_array_length(v_ring);
      IF v_n < 3 THEN
        CONTINUE;
      END IF;

      -- Standard ray-casting point-in-polygon test: count how many times a
      -- ray cast eastward from (p_lng, p_lat) crosses an edge of the
      -- ring; odd crossing count = inside.
      v_inside := FALSE;
      j := v_n - 1;
      FOR i IN 0 .. v_n - 1 LOOP
        v_xi := ((v_ring -> i) ->> 0)::DOUBLE PRECISION; -- lng
        v_yi := ((v_ring -> i) ->> 1)::DOUBLE PRECISION; -- lat
        v_xj := ((v_ring -> j) ->> 0)::DOUBLE PRECISION;
        v_yj := ((v_ring -> j) ->> 1)::DOUBLE PRECISION;

        -- Nested IFs (not a single AND'd expression) so the division
        -- below only ever executes when v_yi <> v_yj is already
        -- guaranteed by the outer condition -- avoids any division by
        -- zero risk from relying on unspecified AND short-circuit order.
        IF (v_yi > p_lat) <> (v_yj > p_lat) THEN
          IF p_lng < (v_xj - v_xi) * (p_lat - v_yi) / (v_yj - v_yi) + v_xi THEN
            v_inside := NOT v_inside;
          END IF;
        END IF;

        j := i;
      END LOOP;

      IF v_inside THEN
        RETURN TRUE;
      END IF;
    END IF;
  END LOOP;

  RETURN FALSE;
END;
$$;


ALTER FUNCTION public.is_within_service_area(p_lat double precision, p_lng double precision) OWNER TO project_admin;

-- FUNCTION: notify_order_update()

CREATE FUNCTION public.notify_order_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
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
      'updated_at', NEW.updated_at
    )
  );

  RETURN NEW;
END;
$$;


ALTER FUNCTION public.notify_order_update() OWNER TO project_admin;

-- FUNCTION: notify_pending_order()

CREATE FUNCTION public.notify_pending_order() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
BEGIN
  PERFORM realtime.publish(
    'orders:pending',
    'pending_order',
    jsonb_build_object(
      'id', NEW.id,
      'status', NEW.status,
      'driver_id', NEW.driver_id,
      'vehicle_type', NEW.vehicle_type,
      'pickup_address', NEW.pickup_address,
      'pickup_lat', NEW.pickup_lat,
      'pickup_lng', NEW.pickup_lng,
      'dropoff_address', NEW.dropoff_address,
      'dropoff_lat', NEW.dropoff_lat,
      'dropoff_lng', NEW.dropoff_lng,
      'fare_amount', NEW.fare_amount,
      'created_at', NEW.created_at
    )
  );

  RETURN NEW;
END;
$$;


ALTER FUNCTION public.notify_pending_order() OWNER TO project_admin;

-- FUNCTION: recalculate_driver_risk_score()

CREATE FUNCTION public.recalculate_driver_risk_score() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
  v_violation_count INTEGER;
  v_penalty         INTEGER;
BEGIN
  SELECT
    COUNT(*),
    COALESCE(SUM(CASE priority
      WHEN 'critical' THEN 15
      WHEN 'high'      THEN 10
      WHEN 'medium'    THEN 5
      WHEN 'low'       THEN 2
      ELSE 0
    END), 0)
  INTO v_violation_count, v_penalty
  FROM public.safety_incidents
  WHERE driver_id = NEW.driver_id;

  INSERT INTO public.driver_risk_scores (driver_id, risk_score, violation_count, last_calculated_at)
  VALUES (NEW.driver_id, GREATEST(0, 100 - v_penalty), v_violation_count, NOW())
  ON CONFLICT (driver_id) DO UPDATE
    SET risk_score = EXCLUDED.risk_score,
        violation_count = EXCLUDED.violation_count,
        last_calculated_at = EXCLUDED.last_calculated_at;

  RETURN NEW;
END;
$$;


ALTER FUNCTION public.recalculate_driver_risk_score() OWNER TO project_admin;

-- FUNCTION: set_certification_status()

CREATE FUNCTION public.set_certification_status() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.expires_at < CURRENT_DATE THEN
    NEW.status := 'expired';
  ELSIF NEW.expires_at <= CURRENT_DATE + INTERVAL '30 days' THEN
    NEW.status := 'expiring_soon';
  ELSE
    NEW.status := 'active';
  END IF;
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.set_certification_status() OWNER TO project_admin;

-- FUNCTION: update_updated_at_column()

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.update_updated_at_column() OWNER TO project_admin;

-- FUNCTION: upgrade_customer_to_driver(uuid, date, text, text, jsonb)

CREATE FUNCTION public.upgrade_customer_to_driver(customer_id uuid, dob date, nrc text, address text, vehicle jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_customer public.customers%ROWTYPE;
  v_driver   public.drivers%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Only admins can upgrade customers to drivers';
  END IF;

  SELECT * INTO v_customer FROM public.customers WHERE id = customer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found';
  END IF;

  IF v_customer.auth_id IS NULL THEN
    RAISE EXCEPTION 'Customer has no linked login (auth_id is empty)';
  END IF;

  IF EXISTS (SELECT 1 FROM public.drivers WHERE auth_id = v_customer.auth_id) THEN
    RAISE EXCEPTION 'User is already a driver';
  END IF;

  IF EXISTS (SELECT 1 FROM public.drivers WHERE email = v_customer.email) THEN
    RAISE EXCEPTION 'A driver with this email already exists';
  END IF;

  IF EXISTS (SELECT 1 FROM public.drivers WHERE nrc = upgrade_customer_to_driver.nrc) THEN
    RAISE EXCEPTION 'A driver with this NRC already exists';
  END IF;

  INSERT INTO public.drivers (
    auth_id, first_name, last_name, email, phone_number, profile_photo_url,
    date_of_birth, nrc, residential_address,
    vehicle_type, vehicle_make, vehicle_model, vehicle_year, vehicle_color, license_plate,
    account_status, driver_status
  ) VALUES (
    v_customer.auth_id, v_customer.first_name, v_customer.last_name, v_customer.email,
    v_customer.phone_number, v_customer.profile_photo_url,
    dob, nrc, address,
    vehicle->>'type', vehicle->>'make', vehicle->>'model',
    (vehicle->>'year')::integer, vehicle->>'color', vehicle->>'license_plate',
    'approved', 'offline'
  )
  RETURNING * INTO v_driver;

  RETURN to_jsonb(v_driver);
END;
$$;


ALTER FUNCTION public.upgrade_customer_to_driver(customer_id uuid, dob date, nrc text, address text, vehicle jsonb) OWNER TO project_admin;

-- FUNCTION: validate_order_service_area()

CREATE FUNCTION public.validate_order_service_area() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NOT public.is_within_service_area(NEW.pickup_lat, NEW.pickup_lng) THEN
    RAISE EXCEPTION 'Service not available in this area';
  END IF;
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.validate_order_service_area() OWNER TO project_admin;

-- TABLE: admins

CREATE TABLE public.admins (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    auth_id uuid NOT NULL,
    full_name text NOT NULL,
    email text NOT NULL,
    phone text,
    province text,
    district text,
    city text,
    description text,
    account_status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    role text,
    last_login_at timestamp with time zone,
    CONSTRAINT admins_account_status_check CHECK ((account_status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


ALTER TABLE public.admins OWNER TO project_admin;

-- TABLE: audit_logs

CREATE TABLE public.audit_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    action_type text NOT NULL,
    description text,
    performed_by uuid,
    target_type text,
    target_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE public.audit_logs OWNER TO project_admin;

-- TABLE: customers

CREATE TABLE public.customers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    auth_id uuid,
    first_name text,
    last_name text,
    email text,
    phone_number text,
    country_code text DEFAULT '+260'::text,
    profile_photo_url text,
    gender text,
    age integer,
    account_type text DEFAULT 'passenger'::text NOT NULL,
    account_status text DEFAULT 'active'::text NOT NULL,
    is_verified boolean DEFAULT false,
    email_verified boolean DEFAULT false,
    phone_verified boolean DEFAULT false,
    rating numeric(3,2) DEFAULT 0.00,
    total_ratings integer DEFAULT 0,
    total_completed_rides integer DEFAULT 0,
    total_cancelled_rides integer DEFAULT 0,
    preferred_payment_method text DEFAULT 'cash'::text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    wallet_balance numeric(12,2) DEFAULT 0 NOT NULL,
    profile_photo_key text,
    push_token text,
    CONSTRAINT customers_account_status_check CHECK ((account_status = ANY (ARRAY['active'::text, 'suspended'::text, 'pending'::text, 'deleted'::text]))),
    CONSTRAINT customers_account_type_check CHECK ((account_type = 'passenger'::text)),
    CONSTRAINT customers_age_check CHECK (((age >= 16) AND (age <= 100))),
    CONSTRAINT customers_gender_check CHECK ((gender = ANY (ARRAY['male'::text, 'female'::text, 'other'::text, 'prefer_not_to_say'::text]))),
    CONSTRAINT customers_preferred_payment_method_check CHECK ((preferred_payment_method = ANY (ARRAY['cash'::text, 'airtel_money'::text, 'mtn_money'::text, 'card'::text]))),
    CONSTRAINT customers_rating_check CHECK (((rating >= (0)::numeric) AND (rating <= (5)::numeric)))
);


ALTER TABLE public.customers OWNER TO project_admin;

-- COMMENT: COLUMN customers.profile_photo_key

COMMENT ON COLUMN public.customers.profile_photo_key IS 'Storage key of the shared avatar object in profile-photos; url is its display URL';


-- TABLE: driver_certifications

CREATE TABLE public.driver_certifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    driver_id uuid NOT NULL,
    certification_type text NOT NULL,
    issued_at date NOT NULL,
    expires_at date NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT driver_certifications_status_check CHECK ((status = ANY (ARRAY['active'::text, 'expiring_soon'::text, 'expired'::text])))
);


ALTER TABLE public.driver_certifications OWNER TO project_admin;

-- SEQUENCE: driver_code_seq

CREATE SEQUENCE public.driver_code_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE public.driver_code_seq OWNER TO project_admin;

-- TABLE: driver_risk_scores

CREATE TABLE public.driver_risk_scores (
    driver_id uuid NOT NULL,
    risk_score integer DEFAULT 100 NOT NULL,
    violation_count integer DEFAULT 0 NOT NULL,
    last_calculated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT driver_risk_scores_risk_score_check CHECK (((risk_score >= 0) AND (risk_score <= 100))),
    CONSTRAINT driver_risk_scores_violation_count_check CHECK ((violation_count >= 0))
);


ALTER TABLE public.driver_risk_scores OWNER TO project_admin;

-- TABLE: drivers

CREATE TABLE public.drivers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    auth_id uuid,
    first_name text NOT NULL,
    last_name text NOT NULL,
    email text NOT NULL,
    phone_number text NOT NULL,
    profile_photo_url text,
    account_status text DEFAULT 'pending'::text NOT NULL,
    driver_status text DEFAULT 'offline'::text NOT NULL,
    vehicle_make text,
    vehicle_model text,
    vehicle_year integer,
    license_plate text,
    rating numeric(2,1) DEFAULT 0 NOT NULL,
    total_ratings integer DEFAULT 0 NOT NULL,
    total_completed_rides integer DEFAULT 0 NOT NULL,
    total_cancelled_rides integer DEFAULT 0 NOT NULL,
    total_earnings numeric(12,2) DEFAULT 0 NOT NULL,
    current_lat double precision,
    current_lng double precision,
    location_updated_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    drivers_license_url text,
    vehicle_registration_url text,
    insurance_certificate_url text,
    drivers_license_key text,
    vehicle_registration_key text,
    insurance_certificate_key text,
    profile_photo_key text,
    vehicle_type text DEFAULT 'economy'::text NOT NULL,
    push_token text,
    driver_code text DEFAULT ('DRV-'::text || lpad((nextval('public.driver_code_seq'::regclass))::text, 5, '0'::text)) NOT NULL,
    service_credit_balance numeric DEFAULT 0 NOT NULL,
    date_of_birth date,
    nrc text,
    residential_address text,
    vehicle_color text,
    CONSTRAINT drivers_account_status_check CHECK ((account_status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'suspended'::text, 'inactive'::text]))),
    CONSTRAINT drivers_driver_status_check CHECK ((driver_status = ANY (ARRAY['online'::text, 'offline'::text]))),
    CONSTRAINT drivers_vehicle_type_check CHECK ((vehicle_type = ANY (ARRAY['economy'::text, 'comfort'::text, 'bike'::text, 'tricycle'::text, 'truck'::text])))
);


ALTER TABLE public.drivers OWNER TO project_admin;

-- COMMENT: COLUMN drivers.profile_photo_key

COMMENT ON COLUMN public.drivers.profile_photo_key IS 'NULL = linked to customer shared avatar (url is a synced mirror); non-null = driver-specific photo';


-- TABLE: earnings_transactions

CREATE TABLE public.earnings_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    driver_id uuid NOT NULL,
    order_id uuid,
    type text NOT NULL,
    amount numeric NOT NULL,
    balance_after numeric NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT earnings_transactions_type_check CHECK ((type = ANY (ARRAY['trip_earning'::text, 'payout'::text, 'adjustment'::text])))
);


ALTER TABLE public.earnings_transactions OWNER TO project_admin;

-- TABLE: inspection_centers

CREATE TABLE public.inspection_centers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    location text NOT NULL,
    capacity integer DEFAULT 0 NOT NULL,
    open_slots integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inspection_centers_capacity_check CHECK ((capacity >= 0)),
    CONSTRAINT inspection_centers_check CHECK (((open_slots >= 0) AND (open_slots <= capacity)))
);


ALTER TABLE public.inspection_centers OWNER TO project_admin;

-- TABLE: library

CREATE TABLE public.library (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    category text NOT NULL,
    value text NOT NULL,
    normalized_value text NOT NULL,
    parent_value text,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.library OWNER TO project_admin;

-- TABLE: messages

CREATE TABLE public.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid NOT NULL,
    sender_type text NOT NULL,
    sender_id uuid NOT NULL,
    message_text text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT messages_sender_type_check CHECK ((sender_type = ANY (ARRAY['customer'::text, 'driver'::text])))
);


ALTER TABLE public.messages OWNER TO project_admin;

-- TABLE: orders

CREATE TABLE public.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid,
    driver_id uuid,
    status text DEFAULT 'pending'::text NOT NULL,
    pickup_address text,
    pickup_lat double precision,
    pickup_lng double precision,
    dropoff_address text,
    dropoff_lat double precision,
    dropoff_lng double precision,
    fare_amount numeric(10,2) DEFAULT 0 NOT NULL,
    payment_method text,
    requested_at timestamp with time zone DEFAULT now(),
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    base_fare numeric(10,2) DEFAULT 5.00 NOT NULL,
    service_fee_pct numeric(5,2) DEFAULT 10.00 NOT NULL,
    service_fee_amount numeric(10,2) DEFAULT 0 NOT NULL,
    order_number integer NOT NULL,
    driver_heading double precision,
    driver_current_lat double precision,
    driver_current_lng double precision,
    estimated_arrival_minutes integer,
    distance_to_pickup_km double precision,
    trip_started_at timestamp with time zone,
    driver_arrived_at timestamp with time zone,
    vehicle_type text,
    accepted_at timestamp with time zone,
    expires_at timestamp with time zone DEFAULT (now() + '00:03:00'::interval) NOT NULL,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    distance_fare_amount numeric(10,2) DEFAULT 0 NOT NULL,
    time_fare_amount numeric(10,2) DEFAULT 0 NOT NULL,
    trip_distance_km double precision,
    trip_duration_minutes integer,
    waiting_fare_amount numeric DEFAULT 0 NOT NULL,
    driver_earnings numeric DEFAULT 0 NOT NULL,
    vehicle_multiplier numeric DEFAULT 1 NOT NULL,
    actual_distance_km double precision,
    actual_waiting_minutes numeric,
    cancellation_reason text,
    surcharge_multiplier numeric DEFAULT 1 NOT NULL,
    CONSTRAINT orders_actual_distance_km_check CHECK ((actual_distance_km >= (0)::double precision)),
    CONSTRAINT orders_actual_waiting_minutes_check CHECK ((actual_waiting_minutes >= (0)::numeric)),
    CONSTRAINT orders_cancellation_reason_check CHECK (((cancellation_reason IS NULL) OR (cancellation_reason = ANY (ARRAY['driver_too_far'::text, 'changed_mind'::text, 'payment_failure'::text, 'wait_time'::text, 'other'::text])))),
    CONSTRAINT orders_cancelled_by_check CHECK (((cancelled_by IS NULL) OR (cancelled_by = ANY (ARRAY['customer'::text, 'system'::text])))),
    CONSTRAINT orders_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'in_progress'::text, 'completed'::text, 'cancelled'::text, 'expired'::text]))),
    CONSTRAINT orders_surcharge_multiplier_check CHECK ((surcharge_multiplier > (0)::numeric)),
    CONSTRAINT orders_vehicle_multiplier_check CHECK ((vehicle_multiplier > (0)::numeric)),
    CONSTRAINT orders_vehicle_type_check CHECK (((vehicle_type IS NULL) OR (vehicle_type = ANY (ARRAY['economy'::text, 'comfort'::text, 'bike'::text, 'tricycle'::text, 'truck'::text]))))
);


ALTER TABLE public.orders OWNER TO project_admin;

-- SEQUENCE: orders_order_number_seq

CREATE SEQUENCE public.orders_order_number_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE public.orders_order_number_seq OWNER TO project_admin;

-- SEQUENCE OWNED BY: orders_order_number_seq

ALTER SEQUENCE public.orders_order_number_seq OWNED BY public.orders.order_number;


-- TABLE: ratings

CREATE TABLE public.ratings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    driver_id uuid NOT NULL,
    rating smallint NOT NULL,
    comment text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    rated_by text DEFAULT 'customer'::text NOT NULL,
    driving_skill smallint,
    cleanliness smallint,
    driver_communication smallint,
    punctuality smallint,
    payment smallint,
    passenger_communication smallint,
    CONSTRAINT ratings_cleanliness_check CHECK (((cleanliness >= 1) AND (cleanliness <= 5))),
    CONSTRAINT ratings_driver_communication_check CHECK (((driver_communication >= 1) AND (driver_communication <= 5))),
    CONSTRAINT ratings_driving_skill_check CHECK (((driving_skill >= 1) AND (driving_skill <= 5))),
    CONSTRAINT ratings_passenger_communication_check CHECK (((passenger_communication >= 1) AND (passenger_communication <= 5))),
    CONSTRAINT ratings_payment_check CHECK (((payment >= 1) AND (payment <= 5))),
    CONSTRAINT ratings_punctuality_check CHECK (((punctuality >= 1) AND (punctuality <= 5))),
    CONSTRAINT ratings_rated_by_check CHECK ((rated_by = ANY (ARRAY['customer'::text, 'driver'::text]))),
    CONSTRAINT ratings_rating_check CHECK (((rating >= 1) AND (rating <= 5)))
);


ALTER TABLE public.ratings OWNER TO project_admin;

-- TABLE: regulatory_compliance_status

CREATE TABLE public.regulatory_compliance_status (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    compliance_type text NOT NULL,
    status text DEFAULT 'compliant'::text NOT NULL,
    progress_pct integer DEFAULT 0 NOT NULL,
    zone text,
    deadline_or_expiry date,
    last_reviewed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT regulatory_compliance_status_progress_pct_check CHECK (((progress_pct >= 0) AND (progress_pct <= 100))),
    CONSTRAINT regulatory_compliance_status_status_check CHECK ((status = ANY (ARRAY['compliant'::text, 'action_required'::text, 'overdue'::text])))
);


ALTER TABLE public.regulatory_compliance_status OWNER TO project_admin;

-- TABLE: report_exports

CREATE TABLE public.report_exports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    report_type text NOT NULL,
    format text NOT NULL,
    date_range_start date,
    date_range_end date,
    generated_by uuid,
    file_url text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT report_exports_format_check CHECK ((format = ANY (ARRAY['csv'::text, 'xlsx'::text, 'pdf'::text])))
);


ALTER TABLE public.report_exports OWNER TO project_admin;

-- TABLE: safety_incidents

CREATE TABLE public.safety_incidents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    driver_id uuid NOT NULL,
    incident_type text NOT NULL,
    zone text,
    priority text DEFAULT 'medium'::text NOT NULL,
    status text DEFAULT 'investigating'::text NOT NULL,
    description text,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT safety_incidents_incident_type_check CHECK ((incident_type = ANY (ARRAY['harsh_braking'::text, 'speeding'::text, 'customer_complaint'::text, 'other'::text]))),
    CONSTRAINT safety_incidents_priority_check CHECK ((priority = ANY (ARRAY['critical'::text, 'high'::text, 'medium'::text, 'low'::text]))),
    CONSTRAINT safety_incidents_status_check CHECK ((status = ANY (ARRAY['critical'::text, 'reviewing'::text, 'investigating'::text, 'resolved'::text])))
);


ALTER TABLE public.safety_incidents OWNER TO project_admin;

-- TABLE: saved_addresses

CREATE TABLE public.saved_addresses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid NOT NULL,
    label text NOT NULL,
    address text NOT NULL,
    lat numeric(10,7) NOT NULL,
    lng numeric(10,7) NOT NULL,
    icon text DEFAULT 'location'::text,
    is_default boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.saved_addresses OWNER TO project_admin;

-- TABLE: service_areas

CREATE TABLE public.service_areas (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    area_code text,
    polygon_coordinates jsonb,
    status text DEFAULT 'active'::text NOT NULL,
    estimated_demand text,
    fleet_size integer DEFAULT 0,
    base_fare_multiplier numeric DEFAULT 1.0,
    service_types text[] DEFAULT ARRAY['economy'::text],
    updated_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    vehicle_type_ids uuid[] DEFAULT '{}'::uuid[],
    province text DEFAULT ''::text NOT NULL,
    district text DEFAULT ''::text NOT NULL,
    center_lat double precision,
    center_lng double precision,
    area_type text DEFAULT 'polygon'::text NOT NULL,
    radius_meters double precision,
    CONSTRAINT service_areas_area_shape_check CHECK ((((area_type <> 'polygon'::text) OR (polygon_coordinates IS NOT NULL)) AND ((area_type <> 'radius'::text) OR ((radius_meters IS NOT NULL) AND (center_lat IS NOT NULL) AND (center_lng IS NOT NULL))))),
    CONSTRAINT service_areas_area_type_check CHECK ((area_type = ANY (ARRAY['polygon'::text, 'radius'::text]))),
    CONSTRAINT service_areas_estimated_demand_check CHECK ((estimated_demand = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))),
    CONSTRAINT service_areas_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text])))
);


ALTER TABLE public.service_areas OWNER TO project_admin;

-- TABLE: service_credit_transactions

CREATE TABLE public.service_credit_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    driver_id uuid NOT NULL,
    order_id uuid,
    type text NOT NULL,
    amount numeric NOT NULL,
    balance_after numeric NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT service_credit_transactions_type_check CHECK ((type = ANY (ARRAY['top_up'::text, 'service_fee'::text, 'adjustment'::text])))
);


ALTER TABLE public.service_credit_transactions OWNER TO project_admin;

-- TABLE: vehicle_classes

CREATE TABLE public.vehicle_classes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    icon_svg_url text,
    icon_svg_key text,
    max_capacity integer NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    display_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    vehicle_type text,
    base_fare numeric DEFAULT 25 NOT NULL,
    min_fare numeric DEFAULT 35 NOT NULL,
    per_km numeric DEFAULT 8 NOT NULL,
    per_minute numeric DEFAULT 2 NOT NULL,
    per_minute_waiting numeric DEFAULT 1.5 NOT NULL,
    cancellation_fee numeric DEFAULT 0 NOT NULL,
    night_rate_multiplier numeric DEFAULT 1.0 NOT NULL,
    peak_multiplier numeric DEFAULT 1.0 NOT NULL,
    vehicle_multiplier numeric DEFAULT 1 NOT NULL,
    platform_commission_pct numeric DEFAULT 0 NOT NULL,
    driver_commission_pct numeric DEFAULT 0 NOT NULL,
    CONSTRAINT vehicle_classes_cancellation_fee_check CHECK ((cancellation_fee >= (0)::numeric)),
    CONSTRAINT vehicle_classes_driver_commission_pct_check CHECK (((driver_commission_pct >= (0)::numeric) AND (driver_commission_pct <= (100)::numeric))),
    CONSTRAINT vehicle_classes_max_capacity_check CHECK ((max_capacity > 0)),
    CONSTRAINT vehicle_classes_night_rate_multiplier_check CHECK ((night_rate_multiplier > (0)::numeric)),
    CONSTRAINT vehicle_classes_peak_multiplier_check CHECK ((peak_multiplier > (0)::numeric)),
    CONSTRAINT vehicle_classes_platform_commission_pct_check CHECK (((platform_commission_pct >= (0)::numeric) AND (platform_commission_pct <= (100)::numeric))),
    CONSTRAINT vehicle_classes_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text]))),
    CONSTRAINT vehicle_classes_vehicle_multiplier_check CHECK ((vehicle_multiplier > (0)::numeric)),
    CONSTRAINT vehicle_classes_vehicle_type_check CHECK (((vehicle_type IS NULL) OR (vehicle_type = ANY (ARRAY['economy'::text, 'comfort'::text, 'bike'::text, 'tricycle'::text, 'truck'::text]))))
);


ALTER TABLE public.vehicle_classes OWNER TO project_admin;

-- VIEW: vehicle_classes_public

CREATE VIEW public.vehicle_classes_public AS
 SELECT vehicle_classes.id,
    vehicle_classes.name,
    vehicle_classes.description,
    vehicle_classes.icon_svg_url,
    vehicle_classes.icon_svg_key,
    vehicle_classes.max_capacity,
    vehicle_classes.display_order,
    vehicle_classes.vehicle_type,
    vehicle_classes.base_fare,
    vehicle_classes.min_fare,
    vehicle_classes.per_km,
    vehicle_classes.per_minute,
    vehicle_classes.per_minute_waiting,
    vehicle_classes.cancellation_fee,
    vehicle_classes.night_rate_multiplier,
    vehicle_classes.peak_multiplier,
    vehicle_classes.vehicle_multiplier
   FROM public.vehicle_classes
  WHERE (vehicle_classes.status = 'active'::text);


ALTER VIEW public.vehicle_classes_public OWNER TO project_admin;

-- TABLE: vehicle_inspections

CREATE TABLE public.vehicle_inspections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    driver_id uuid NOT NULL,
    service_center_id uuid,
    scheduled_date date NOT NULL,
    status text DEFAULT 'scheduled'::text NOT NULL,
    result text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT vehicle_inspections_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'completed'::text, 'overdue'::text])))
);


ALTER TABLE public.vehicle_inspections OWNER TO project_admin;

-- DEFAULT: orders order_number

ALTER TABLE ONLY public.orders ALTER COLUMN order_number SET DEFAULT nextval('public.orders_order_number_seq'::regclass);




-- CONSTRAINT: admins admins_auth_id_key

ALTER TABLE ONLY public.admins
    ADD CONSTRAINT admins_auth_id_key UNIQUE (auth_id);


-- CONSTRAINT: admins admins_email_key

ALTER TABLE ONLY public.admins
    ADD CONSTRAINT admins_email_key UNIQUE (email);


-- CONSTRAINT: admins admins_pkey

ALTER TABLE ONLY public.admins
    ADD CONSTRAINT admins_pkey PRIMARY KEY (id);


-- CONSTRAINT: audit_logs audit_logs_pkey

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);


-- CONSTRAINT: customers customers_auth_id_key

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_auth_id_key UNIQUE (auth_id);


-- CONSTRAINT: customers customers_email_key

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_email_key UNIQUE (email);


-- CONSTRAINT: customers customers_phone_number_key

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_phone_number_key UNIQUE (phone_number);


-- CONSTRAINT: customers customers_pkey

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


-- CONSTRAINT: driver_certifications driver_certifications_pkey

ALTER TABLE ONLY public.driver_certifications
    ADD CONSTRAINT driver_certifications_pkey PRIMARY KEY (id);


-- CONSTRAINT: driver_risk_scores driver_risk_scores_pkey

ALTER TABLE ONLY public.driver_risk_scores
    ADD CONSTRAINT driver_risk_scores_pkey PRIMARY KEY (driver_id);


-- CONSTRAINT: drivers drivers_auth_id_key

ALTER TABLE ONLY public.drivers
    ADD CONSTRAINT drivers_auth_id_key UNIQUE (auth_id);


-- CONSTRAINT: drivers drivers_driver_code_key

ALTER TABLE ONLY public.drivers
    ADD CONSTRAINT drivers_driver_code_key UNIQUE (driver_code);


-- CONSTRAINT: drivers drivers_email_key

ALTER TABLE ONLY public.drivers
    ADD CONSTRAINT drivers_email_key UNIQUE (email);


-- CONSTRAINT: drivers drivers_nrc_key

ALTER TABLE ONLY public.drivers
    ADD CONSTRAINT drivers_nrc_key UNIQUE (nrc);


-- CONSTRAINT: drivers drivers_pkey

ALTER TABLE ONLY public.drivers
    ADD CONSTRAINT drivers_pkey PRIMARY KEY (id);


-- CONSTRAINT: earnings_transactions earnings_transactions_pkey

ALTER TABLE ONLY public.earnings_transactions
    ADD CONSTRAINT earnings_transactions_pkey PRIMARY KEY (id);


-- CONSTRAINT: inspection_centers inspection_centers_pkey

ALTER TABLE ONLY public.inspection_centers
    ADD CONSTRAINT inspection_centers_pkey PRIMARY KEY (id);


-- CONSTRAINT: library library_category_normalized_value_parent_value_key

ALTER TABLE ONLY public.library
    ADD CONSTRAINT library_category_normalized_value_parent_value_key UNIQUE (category, normalized_value, parent_value);


-- CONSTRAINT: library library_pkey

ALTER TABLE ONLY public.library
    ADD CONSTRAINT library_pkey PRIMARY KEY (id);


-- CONSTRAINT: messages messages_pkey

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);


-- CONSTRAINT: orders orders_order_number_unique

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_order_number_unique UNIQUE (order_number);


-- CONSTRAINT: orders orders_pkey

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


-- CONSTRAINT: ratings ratings_order_id_rated_by_key

ALTER TABLE ONLY public.ratings
    ADD CONSTRAINT ratings_order_id_rated_by_key UNIQUE (order_id, rated_by);


-- CONSTRAINT: ratings ratings_pkey

ALTER TABLE ONLY public.ratings
    ADD CONSTRAINT ratings_pkey PRIMARY KEY (id);


-- CONSTRAINT: regulatory_compliance_status regulatory_compliance_status_pkey

ALTER TABLE ONLY public.regulatory_compliance_status
    ADD CONSTRAINT regulatory_compliance_status_pkey PRIMARY KEY (id);


-- CONSTRAINT: report_exports report_exports_pkey

ALTER TABLE ONLY public.report_exports
    ADD CONSTRAINT report_exports_pkey PRIMARY KEY (id);


-- CONSTRAINT: safety_incidents safety_incidents_pkey

ALTER TABLE ONLY public.safety_incidents
    ADD CONSTRAINT safety_incidents_pkey PRIMARY KEY (id);


-- CONSTRAINT: saved_addresses saved_addresses_pkey

ALTER TABLE ONLY public.saved_addresses
    ADD CONSTRAINT saved_addresses_pkey PRIMARY KEY (id);


-- CONSTRAINT: service_areas service_areas_area_code_key

ALTER TABLE ONLY public.service_areas
    ADD CONSTRAINT service_areas_area_code_key UNIQUE (area_code);


-- CONSTRAINT: service_areas service_areas_pkey

ALTER TABLE ONLY public.service_areas
    ADD CONSTRAINT service_areas_pkey PRIMARY KEY (id);


-- CONSTRAINT: service_credit_transactions service_credit_transactions_pkey

ALTER TABLE ONLY public.service_credit_transactions
    ADD CONSTRAINT service_credit_transactions_pkey PRIMARY KEY (id);


-- CONSTRAINT: vehicle_classes vehicle_classes_name_key

ALTER TABLE ONLY public.vehicle_classes
    ADD CONSTRAINT vehicle_classes_name_key UNIQUE (name);


-- CONSTRAINT: vehicle_classes vehicle_classes_pkey

ALTER TABLE ONLY public.vehicle_classes
    ADD CONSTRAINT vehicle_classes_pkey PRIMARY KEY (id);


-- CONSTRAINT: vehicle_classes vehicle_classes_vehicle_type_key

ALTER TABLE ONLY public.vehicle_classes
    ADD CONSTRAINT vehicle_classes_vehicle_type_key UNIQUE (vehicle_type);


-- CONSTRAINT: vehicle_inspections vehicle_inspections_pkey

ALTER TABLE ONLY public.vehicle_inspections
    ADD CONSTRAINT vehicle_inspections_pkey PRIMARY KEY (id);


-- INDEX: idx_audit_logs_created_at

CREATE INDEX idx_audit_logs_created_at ON public.audit_logs USING btree (created_at DESC);


-- INDEX: idx_audit_logs_performed_by

CREATE INDEX idx_audit_logs_performed_by ON public.audit_logs USING btree (performed_by);


-- INDEX: idx_audit_logs_target

CREATE INDEX idx_audit_logs_target ON public.audit_logs USING btree (target_type, target_id);


-- INDEX: idx_driver_certifications_driver_id

CREATE INDEX idx_driver_certifications_driver_id ON public.driver_certifications USING btree (driver_id);


-- INDEX: idx_driver_certifications_expires_at

CREATE INDEX idx_driver_certifications_expires_at ON public.driver_certifications USING btree (expires_at);


-- INDEX: idx_drivers_account_status

CREATE INDEX idx_drivers_account_status ON public.drivers USING btree (account_status);


-- INDEX: idx_drivers_created_at

CREATE INDEX idx_drivers_created_at ON public.drivers USING btree (created_at DESC);


-- INDEX: idx_drivers_driver_status

CREATE INDEX idx_drivers_driver_status ON public.drivers USING btree (driver_status);


-- INDEX: idx_earnings_transactions_driver_id

CREATE INDEX idx_earnings_transactions_driver_id ON public.earnings_transactions USING btree (driver_id, created_at DESC);


-- INDEX: idx_library_category

CREATE INDEX idx_library_category ON public.library USING btree (category);


-- INDEX: idx_library_category_parent

CREATE INDEX idx_library_category_parent ON public.library USING btree (category, parent_value);


-- INDEX: idx_messages_order_id_created_at

CREATE INDEX idx_messages_order_id_created_at ON public.messages USING btree (order_id, created_at);


-- INDEX: idx_orders_completed_at

CREATE INDEX idx_orders_completed_at ON public.orders USING btree (completed_at DESC);


-- INDEX: idx_orders_customer_id

CREATE INDEX idx_orders_customer_id ON public.orders USING btree (customer_id);


-- INDEX: idx_orders_driver_id

CREATE INDEX idx_orders_driver_id ON public.orders USING btree (driver_id);


-- INDEX: idx_orders_pending_expires_at

CREATE INDEX idx_orders_pending_expires_at ON public.orders USING btree (expires_at) WHERE (status = 'pending'::text);


-- INDEX: idx_orders_status

CREATE INDEX idx_orders_status ON public.orders USING btree (status);


-- INDEX: idx_ratings_customer_id

CREATE INDEX idx_ratings_customer_id ON public.ratings USING btree (customer_id);


-- INDEX: idx_ratings_driver_id

CREATE INDEX idx_ratings_driver_id ON public.ratings USING btree (driver_id);


-- INDEX: idx_regulatory_compliance_status_status

CREATE INDEX idx_regulatory_compliance_status_status ON public.regulatory_compliance_status USING btree (status);


-- INDEX: idx_safety_incidents_driver_id

CREATE INDEX idx_safety_incidents_driver_id ON public.safety_incidents USING btree (driver_id);


-- INDEX: idx_safety_incidents_occurred_at

CREATE INDEX idx_safety_incidents_occurred_at ON public.safety_incidents USING btree (occurred_at DESC);


-- INDEX: idx_safety_incidents_status

CREATE INDEX idx_safety_incidents_status ON public.safety_incidents USING btree (status);


-- INDEX: idx_saved_addresses_customer_id

CREATE INDEX idx_saved_addresses_customer_id ON public.saved_addresses USING btree (customer_id);


-- INDEX: idx_service_areas_status

CREATE INDEX idx_service_areas_status ON public.service_areas USING btree (status);


-- INDEX: idx_service_credit_transactions_driver_id

CREATE INDEX idx_service_credit_transactions_driver_id ON public.service_credit_transactions USING btree (driver_id, created_at DESC);


-- INDEX: idx_vehicle_classes_display_order

CREATE INDEX idx_vehicle_classes_display_order ON public.vehicle_classes USING btree (display_order);


-- INDEX: idx_vehicle_classes_status

CREATE INDEX idx_vehicle_classes_status ON public.vehicle_classes USING btree (status);


-- INDEX: idx_vehicle_inspections_driver_id

CREATE INDEX idx_vehicle_inspections_driver_id ON public.vehicle_inspections USING btree (driver_id);


-- INDEX: idx_vehicle_inspections_scheduled_date

CREATE INDEX idx_vehicle_inspections_scheduled_date ON public.vehicle_inspections USING btree (scheduled_date);


-- INDEX: idx_vehicle_inspections_service_center_id

CREATE INDEX idx_vehicle_inspections_service_center_id ON public.vehicle_inspections USING btree (service_center_id);


-- TRIGGER: driver_certifications driver_certifications_set_status

CREATE TRIGGER driver_certifications_set_status BEFORE INSERT OR UPDATE OF expires_at ON public.driver_certifications FOR EACH ROW EXECUTE FUNCTION public.set_certification_status();


-- TRIGGER: drivers drivers_create_risk_score

CREATE TRIGGER drivers_create_risk_score AFTER INSERT ON public.drivers FOR EACH ROW EXECUTE FUNCTION public.create_driver_risk_score();


-- TRIGGER: admins guard_admins_self_update

CREATE TRIGGER guard_admins_self_update BEFORE UPDATE ON public.admins FOR EACH ROW EXECUTE FUNCTION public.guard_admins_self_update();


-- TRIGGER: orders order_acceptance_fee_trigger

CREATE TRIGGER order_acceptance_fee_trigger BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.handle_order_acceptance();


-- TRIGGER: orders order_area_validation_trigger

CREATE TRIGGER order_area_validation_trigger BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION public.validate_order_service_area();


-- TRIGGER: orders order_completion_trigger

CREATE TRIGGER order_completion_trigger BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.handle_order_completion();


-- TRIGGER: orders order_creation_fare_trigger

CREATE TRIGGER order_creation_fare_trigger BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION public.handle_order_creation_fare();


-- TRIGGER: orders order_pending_broadcast_trigger

CREATE TRIGGER order_pending_broadcast_trigger AFTER INSERT OR UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.notify_pending_order();


-- TRIGGER: orders order_realtime_trigger

CREATE TRIGGER order_realtime_trigger AFTER UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.notify_order_update();


-- TRIGGER: ratings rating_insert_trigger

CREATE TRIGGER rating_insert_trigger AFTER INSERT ON public.ratings FOR EACH ROW EXECUTE FUNCTION public.handle_new_rating();


-- TRIGGER: safety_incidents safety_incidents_recalculate_risk_score

CREATE TRIGGER safety_incidents_recalculate_risk_score AFTER INSERT ON public.safety_incidents FOR EACH ROW EXECUTE FUNCTION public.recalculate_driver_risk_score();


-- TRIGGER: admins update_admins_updated_at

CREATE TRIGGER update_admins_updated_at BEFORE UPDATE ON public.admins FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


-- TRIGGER: customers update_customers_updated_at

CREATE TRIGGER update_customers_updated_at BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


-- TRIGGER: drivers update_drivers_updated_at

CREATE TRIGGER update_drivers_updated_at BEFORE UPDATE ON public.drivers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


-- TRIGGER: orders update_orders_updated_at

CREATE TRIGGER update_orders_updated_at BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


-- TRIGGER: service_areas update_service_areas_updated_at

CREATE TRIGGER update_service_areas_updated_at BEFORE UPDATE ON public.service_areas FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


-- TRIGGER: vehicle_classes update_vehicle_classes_updated_at

CREATE TRIGGER update_vehicle_classes_updated_at BEFORE UPDATE ON public.vehicle_classes FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


-- FK CONSTRAINT: admins admins_auth_id_fkey

ALTER TABLE ONLY public.admins
    ADD CONSTRAINT admins_auth_id_fkey FOREIGN KEY (auth_id) REFERENCES auth.users(id) ON DELETE CASCADE;


-- FK CONSTRAINT: audit_logs audit_logs_performed_by_fkey

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_performed_by_fkey FOREIGN KEY (performed_by) REFERENCES auth.users(id) ON DELETE SET NULL;


-- FK CONSTRAINT: customers customers_auth_id_fkey

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_auth_id_fkey FOREIGN KEY (auth_id) REFERENCES auth.users(id) ON DELETE CASCADE;


-- FK CONSTRAINT: driver_certifications driver_certifications_driver_id_fkey

ALTER TABLE ONLY public.driver_certifications
    ADD CONSTRAINT driver_certifications_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: driver_risk_scores driver_risk_scores_driver_id_fkey

ALTER TABLE ONLY public.driver_risk_scores
    ADD CONSTRAINT driver_risk_scores_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: drivers drivers_auth_id_fkey

ALTER TABLE ONLY public.drivers
    ADD CONSTRAINT drivers_auth_id_fkey FOREIGN KEY (auth_id) REFERENCES auth.users(id) ON DELETE CASCADE;


-- FK CONSTRAINT: earnings_transactions earnings_transactions_driver_id_fkey

ALTER TABLE ONLY public.earnings_transactions
    ADD CONSTRAINT earnings_transactions_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: earnings_transactions earnings_transactions_order_id_fkey

ALTER TABLE ONLY public.earnings_transactions
    ADD CONSTRAINT earnings_transactions_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE SET NULL;


-- FK CONSTRAINT: messages messages_order_id_fkey

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;


-- FK CONSTRAINT: orders orders_customer_id_fkey

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;


-- FK CONSTRAINT: orders orders_driver_id_fkey

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE SET NULL;


-- FK CONSTRAINT: ratings ratings_customer_id_fkey

ALTER TABLE ONLY public.ratings
    ADD CONSTRAINT ratings_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: ratings ratings_driver_id_fkey

ALTER TABLE ONLY public.ratings
    ADD CONSTRAINT ratings_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: ratings ratings_order_id_fkey

ALTER TABLE ONLY public.ratings
    ADD CONSTRAINT ratings_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;


-- FK CONSTRAINT: safety_incidents safety_incidents_driver_id_fkey

ALTER TABLE ONLY public.safety_incidents
    ADD CONSTRAINT safety_incidents_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: saved_addresses saved_addresses_customer_id_fkey

ALTER TABLE ONLY public.saved_addresses
    ADD CONSTRAINT saved_addresses_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: service_credit_transactions service_credit_transactions_driver_id_fkey

ALTER TABLE ONLY public.service_credit_transactions
    ADD CONSTRAINT service_credit_transactions_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: service_credit_transactions service_credit_transactions_order_id_fkey

ALTER TABLE ONLY public.service_credit_transactions
    ADD CONSTRAINT service_credit_transactions_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE SET NULL;


-- FK CONSTRAINT: vehicle_inspections vehicle_inspections_driver_id_fkey

ALTER TABLE ONLY public.vehicle_inspections
    ADD CONSTRAINT vehicle_inspections_driver_id_fkey FOREIGN KEY (driver_id) REFERENCES public.drivers(id) ON DELETE CASCADE;


-- FK CONSTRAINT: vehicle_inspections vehicle_inspections_service_center_id_fkey

ALTER TABLE ONLY public.vehicle_inspections
    ADD CONSTRAINT vehicle_inspections_service_center_id_fkey FOREIGN KEY (service_center_id) REFERENCES public.inspection_centers(id) ON DELETE SET NULL;


-- ROW SECURITY: admins

ALTER TABLE public.admins ENABLE ROW LEVEL SECURITY;

-- POLICY: admins admins_insert_self

CREATE POLICY admins_insert_self ON public.admins FOR INSERT TO authenticated WITH CHECK ((auth_id = auth.uid()));


-- POLICY: customers admins_manage_customers

CREATE POLICY admins_manage_customers ON public.customers TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: driver_certifications admins_manage_driver_certifications

CREATE POLICY admins_manage_driver_certifications ON public.driver_certifications TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: drivers admins_manage_drivers

CREATE POLICY admins_manage_drivers ON public.drivers TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: inspection_centers admins_manage_inspection_centers

CREATE POLICY admins_manage_inspection_centers ON public.inspection_centers TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: library admins_manage_library

CREATE POLICY admins_manage_library ON public.library TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: orders admins_manage_orders

CREATE POLICY admins_manage_orders ON public.orders TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: regulatory_compliance_status admins_manage_regulatory_compliance_status

CREATE POLICY admins_manage_regulatory_compliance_status ON public.regulatory_compliance_status TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: report_exports admins_manage_report_exports

CREATE POLICY admins_manage_report_exports ON public.report_exports TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: safety_incidents admins_manage_safety_incidents

CREATE POLICY admins_manage_safety_incidents ON public.safety_incidents TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: service_areas admins_manage_service_areas

CREATE POLICY admins_manage_service_areas ON public.service_areas TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: vehicle_classes admins_manage_vehicle_classes

CREATE POLICY admins_manage_vehicle_classes ON public.vehicle_classes TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: vehicle_inspections admins_manage_vehicle_inspections

CREATE POLICY admins_manage_vehicle_inspections ON public.vehicle_inspections TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


-- POLICY: audit_logs admins_read_audit_logs

CREATE POLICY admins_read_audit_logs ON public.audit_logs FOR SELECT TO authenticated USING (public.is_admin());


-- POLICY: driver_risk_scores admins_read_driver_risk_scores

CREATE POLICY admins_read_driver_risk_scores ON public.driver_risk_scores FOR SELECT TO authenticated USING (public.is_admin());


-- POLICY: admins admins_select_self

CREATE POLICY admins_select_self ON public.admins FOR SELECT TO authenticated USING ((auth_id = auth.uid()));


-- POLICY: admins admins_update_self

CREATE POLICY admins_update_self ON public.admins FOR UPDATE TO authenticated USING ((auth_id = auth.uid())) WITH CHECK ((auth_id = auth.uid()));


-- POLICY: audit_logs admins_write_audit_logs

CREATE POLICY admins_write_audit_logs ON public.audit_logs FOR INSERT TO authenticated WITH CHECK (public.is_admin());


-- ROW SECURITY: audit_logs

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- POLICY: library authenticated_read_library

CREATE POLICY authenticated_read_library ON public.library FOR SELECT TO authenticated USING (true);


-- ROW SECURITY: customers

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;

-- POLICY: orders customers_cancel_own_orders

CREATE POLICY customers_cancel_own_orders ON public.orders FOR UPDATE TO authenticated USING ((customer_id = public.current_customer_id())) WITH CHECK (((customer_id = public.current_customer_id()) AND (status = 'cancelled'::text) AND (cancelled_by = 'customer'::text)));


-- POLICY: customers customers_insert_own

CREATE POLICY customers_insert_own ON public.customers FOR INSERT TO authenticated WITH CHECK ((auth_id = ( SELECT auth.uid() AS uid)));


-- POLICY: messages customers_insert_own_order_messages

CREATE POLICY customers_insert_own_order_messages ON public.messages FOR INSERT TO authenticated WITH CHECK (((sender_type = 'customer'::text) AND (sender_id = public.current_customer_id()) AND (EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = messages.order_id) AND (o.customer_id = public.current_customer_id()))))));


-- POLICY: orders customers_insert_own_orders

CREATE POLICY customers_insert_own_orders ON public.orders FOR INSERT TO authenticated WITH CHECK (((customer_id = public.current_customer_id()) AND (status = 'pending'::text) AND (driver_id IS NULL)));


-- POLICY: ratings customers_insert_own_rating

CREATE POLICY customers_insert_own_rating ON public.ratings FOR INSERT TO authenticated WITH CHECK (((rated_by = 'customer'::text) AND (customer_id = public.current_customer_id()) AND (EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = ratings.order_id) AND (o.customer_id = public.current_customer_id()) AND (o.driver_id = ratings.driver_id) AND (o.status = 'completed'::text))))));


-- POLICY: saved_addresses customers_manage_own_addresses

CREATE POLICY customers_manage_own_addresses ON public.saved_addresses TO authenticated USING ((customer_id IN ( SELECT customers.id
   FROM public.customers
  WHERE (customers.auth_id = ( SELECT auth.uid() AS uid))))) WITH CHECK ((customer_id IN ( SELECT customers.id
   FROM public.customers
  WHERE (customers.auth_id = ( SELECT auth.uid() AS uid)))));


-- POLICY: drivers customers_select_assigned_driver

CREATE POLICY customers_select_assigned_driver ON public.drivers FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.driver_id = drivers.id) AND (o.customer_id = public.current_customer_id())))));


-- POLICY: customers customers_select_own

CREATE POLICY customers_select_own ON public.customers FOR SELECT TO authenticated USING ((auth_id = ( SELECT auth.uid() AS uid)));


-- POLICY: messages customers_select_own_order_messages

CREATE POLICY customers_select_own_order_messages ON public.messages FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = messages.order_id) AND (o.customer_id = public.current_customer_id())))));


-- POLICY: orders customers_select_own_orders

CREATE POLICY customers_select_own_orders ON public.orders FOR SELECT TO authenticated USING ((customer_id = public.current_customer_id()));


-- POLICY: ratings customers_select_own_ratings

CREATE POLICY customers_select_own_ratings ON public.ratings FOR SELECT TO authenticated USING ((customer_id = public.current_customer_id()));


-- POLICY: customers customers_update_own

CREATE POLICY customers_update_own ON public.customers FOR UPDATE TO authenticated USING ((auth_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((auth_id = ( SELECT auth.uid() AS uid)));


-- ROW SECURITY: driver_certifications

ALTER TABLE public.driver_certifications ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: driver_risk_scores

ALTER TABLE public.driver_risk_scores ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: drivers

ALTER TABLE public.drivers ENABLE ROW LEVEL SECURITY;

-- POLICY: orders drivers_accept_pending_orders

CREATE POLICY drivers_accept_pending_orders ON public.orders FOR UPDATE TO authenticated USING (((status = 'pending'::text) AND (driver_id IS NULL) AND (expires_at > now()) AND public.is_approved_driver())) WITH CHECK (((driver_id = public.current_driver_id()) AND (status = 'accepted'::text)));


-- POLICY: orders drivers_complete_orders

CREATE POLICY drivers_complete_orders ON public.orders FOR UPDATE TO authenticated USING (((driver_id = public.current_driver_id()) AND (status = 'in_progress'::text))) WITH CHECK (((driver_id = public.current_driver_id()) AND (status = 'completed'::text)));


-- POLICY: drivers drivers_insert_own

CREATE POLICY drivers_insert_own ON public.drivers FOR INSERT TO authenticated WITH CHECK ((auth_id = ( SELECT auth.uid() AS uid)));


-- POLICY: messages drivers_insert_own_order_messages

CREATE POLICY drivers_insert_own_order_messages ON public.messages FOR INSERT TO authenticated WITH CHECK (((sender_type = 'driver'::text) AND (sender_id = public.current_driver_id()) AND (EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = messages.order_id) AND (o.driver_id = public.current_driver_id()))))));


-- POLICY: ratings drivers_insert_own_rating

CREATE POLICY drivers_insert_own_rating ON public.ratings FOR INSERT TO authenticated WITH CHECK (((rated_by = 'driver'::text) AND (driver_id = public.current_driver_id()) AND (EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = ratings.order_id) AND (o.driver_id = public.current_driver_id()) AND (o.customer_id = ratings.customer_id) AND (o.status = 'completed'::text))))));


-- POLICY: customers drivers_select_order_customer

CREATE POLICY drivers_select_order_customer ON public.customers FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.customer_id = customers.id) AND (o.driver_id = public.current_driver_id())))));


-- POLICY: drivers drivers_select_own

CREATE POLICY drivers_select_own ON public.drivers FOR SELECT TO authenticated USING ((auth_id = ( SELECT auth.uid() AS uid)));


-- POLICY: earnings_transactions drivers_select_own_earnings_transactions

CREATE POLICY drivers_select_own_earnings_transactions ON public.earnings_transactions FOR SELECT TO authenticated USING ((driver_id = public.current_driver_id()));


-- POLICY: messages drivers_select_own_order_messages

CREATE POLICY drivers_select_own_order_messages ON public.messages FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = messages.order_id) AND (o.driver_id = public.current_driver_id())))));


-- POLICY: orders drivers_select_own_orders

CREATE POLICY drivers_select_own_orders ON public.orders FOR SELECT TO authenticated USING ((driver_id = public.current_driver_id()));


-- POLICY: ratings drivers_select_own_ratings

CREATE POLICY drivers_select_own_ratings ON public.ratings FOR SELECT TO authenticated USING ((driver_id = public.current_driver_id()));


-- POLICY: service_credit_transactions drivers_select_own_service_credit_transactions

CREATE POLICY drivers_select_own_service_credit_transactions ON public.service_credit_transactions FOR SELECT TO authenticated USING ((driver_id = public.current_driver_id()));


-- POLICY: orders drivers_select_pending_orders

CREATE POLICY drivers_select_pending_orders ON public.orders FOR SELECT TO authenticated USING (((status = 'pending'::text) AND (driver_id IS NULL) AND (expires_at > now()) AND public.is_approved_driver()));


-- POLICY: orders drivers_update_active_orders

CREATE POLICY drivers_update_active_orders ON public.orders FOR UPDATE TO authenticated USING (((driver_id = public.current_driver_id()) AND (status = ANY (ARRAY['accepted'::text, 'in_progress'::text])))) WITH CHECK (((driver_id = public.current_driver_id()) AND (status = ANY (ARRAY['accepted'::text, 'in_progress'::text]))));


-- POLICY: drivers drivers_update_own

CREATE POLICY drivers_update_own ON public.drivers FOR UPDATE TO authenticated USING ((auth_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((auth_id = ( SELECT auth.uid() AS uid)));


-- ROW SECURITY: earnings_transactions

ALTER TABLE public.earnings_transactions ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: inspection_centers

ALTER TABLE public.inspection_centers ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: library

ALTER TABLE public.library ENABLE ROW LEVEL SECURITY;

-- POLICY: admins managers_insert_admins

CREATE POLICY managers_insert_admins ON public.admins FOR INSERT TO authenticated WITH CHECK (public.is_manager(auth.uid()));


-- POLICY: admins managers_select_all_admins

CREATE POLICY managers_select_all_admins ON public.admins FOR SELECT TO authenticated USING (public.is_manager(auth.uid()));


-- POLICY: admins managers_update_all_admins

CREATE POLICY managers_update_all_admins ON public.admins FOR UPDATE TO authenticated USING (public.is_manager(auth.uid())) WITH CHECK (public.is_manager(auth.uid()));


-- ROW SECURITY: messages

ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: orders

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: ratings

ALTER TABLE public.ratings ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: regulatory_compliance_status

ALTER TABLE public.regulatory_compliance_status ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: report_exports

ALTER TABLE public.report_exports ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: safety_incidents

ALTER TABLE public.safety_incidents ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: saved_addresses

ALTER TABLE public.saved_addresses ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: service_areas

ALTER TABLE public.service_areas ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: service_credit_transactions

ALTER TABLE public.service_credit_transactions ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: vehicle_classes

ALTER TABLE public.vehicle_classes ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: vehicle_inspections

ALTER TABLE public.vehicle_inspections ENABLE ROW LEVEL SECURITY;

-- ACL: FUNCTION halfvec_in(cstring, oid, integer)

GRANT ALL ON FUNCTION public.halfvec_in(cstring, oid, integer) TO project_admin;


-- ACL: FUNCTION halfvec_out(public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_out(public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_recv(internal, oid, integer)

GRANT ALL ON FUNCTION public.halfvec_recv(internal, oid, integer) TO project_admin;


-- ACL: FUNCTION halfvec_send(public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_send(public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_typmod_in(cstring[])

GRANT ALL ON FUNCTION public.halfvec_typmod_in(cstring[]) TO project_admin;


-- ACL: FUNCTION sparsevec_in(cstring, oid, integer)

GRANT ALL ON FUNCTION public.sparsevec_in(cstring, oid, integer) TO project_admin;


-- ACL: FUNCTION sparsevec_out(public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_out(public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_recv(internal, oid, integer)

GRANT ALL ON FUNCTION public.sparsevec_recv(internal, oid, integer) TO project_admin;


-- ACL: FUNCTION sparsevec_send(public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_send(public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_typmod_in(cstring[])

GRANT ALL ON FUNCTION public.sparsevec_typmod_in(cstring[]) TO project_admin;


-- ACL: FUNCTION vector_in(cstring, oid, integer)

GRANT ALL ON FUNCTION public.vector_in(cstring, oid, integer) TO project_admin;


-- ACL: FUNCTION vector_out(public.vector)

GRANT ALL ON FUNCTION public.vector_out(public.vector) TO project_admin;


-- ACL: FUNCTION vector_recv(internal, oid, integer)

GRANT ALL ON FUNCTION public.vector_recv(internal, oid, integer) TO project_admin;


-- ACL: FUNCTION vector_send(public.vector)

GRANT ALL ON FUNCTION public.vector_send(public.vector) TO project_admin;


-- ACL: FUNCTION vector_typmod_in(cstring[])

GRANT ALL ON FUNCTION public.vector_typmod_in(cstring[]) TO project_admin;


-- ACL: FUNCTION array_to_halfvec(real[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_halfvec(real[], integer, boolean) TO project_admin;


-- ACL: FUNCTION array_to_vector(real[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_vector(real[], integer, boolean) TO project_admin;


-- ACL: FUNCTION array_to_halfvec(double precision[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_halfvec(double precision[], integer, boolean) TO project_admin;


-- ACL: FUNCTION array_to_vector(double precision[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_vector(double precision[], integer, boolean) TO project_admin;


-- ACL: FUNCTION array_to_halfvec(integer[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_halfvec(integer[], integer, boolean) TO project_admin;


-- ACL: FUNCTION array_to_vector(integer[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_vector(integer[], integer, boolean) TO project_admin;


-- ACL: FUNCTION array_to_halfvec(numeric[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_halfvec(numeric[], integer, boolean) TO project_admin;


-- ACL: FUNCTION array_to_vector(numeric[], integer, boolean)

GRANT ALL ON FUNCTION public.array_to_vector(numeric[], integer, boolean) TO project_admin;


-- ACL: FUNCTION halfvec_to_float4(public.halfvec, integer, boolean)

GRANT ALL ON FUNCTION public.halfvec_to_float4(public.halfvec, integer, boolean) TO project_admin;


-- ACL: FUNCTION halfvec(public.halfvec, integer, boolean)

GRANT ALL ON FUNCTION public.halfvec(public.halfvec, integer, boolean) TO project_admin;


-- ACL: FUNCTION halfvec_to_sparsevec(public.halfvec, integer, boolean)

GRANT ALL ON FUNCTION public.halfvec_to_sparsevec(public.halfvec, integer, boolean) TO project_admin;


-- ACL: FUNCTION halfvec_to_vector(public.halfvec, integer, boolean)

GRANT ALL ON FUNCTION public.halfvec_to_vector(public.halfvec, integer, boolean) TO project_admin;


-- ACL: FUNCTION sparsevec_to_halfvec(public.sparsevec, integer, boolean)

GRANT ALL ON FUNCTION public.sparsevec_to_halfvec(public.sparsevec, integer, boolean) TO project_admin;


-- ACL: FUNCTION sparsevec(public.sparsevec, integer, boolean)

GRANT ALL ON FUNCTION public.sparsevec(public.sparsevec, integer, boolean) TO project_admin;


-- ACL: FUNCTION sparsevec_to_vector(public.sparsevec, integer, boolean)

GRANT ALL ON FUNCTION public.sparsevec_to_vector(public.sparsevec, integer, boolean) TO project_admin;


-- ACL: FUNCTION vector_to_float4(public.vector, integer, boolean)

GRANT ALL ON FUNCTION public.vector_to_float4(public.vector, integer, boolean) TO project_admin;


-- ACL: FUNCTION vector_to_halfvec(public.vector, integer, boolean)

GRANT ALL ON FUNCTION public.vector_to_halfvec(public.vector, integer, boolean) TO project_admin;


-- ACL: FUNCTION vector_to_sparsevec(public.vector, integer, boolean)

GRANT ALL ON FUNCTION public.vector_to_sparsevec(public.vector, integer, boolean) TO project_admin;


-- ACL: FUNCTION vector(public.vector, integer, boolean)

GRANT ALL ON FUNCTION public.vector(public.vector, integer, boolean) TO project_admin;


-- ACL: FUNCTION add_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text)

REVOKE ALL ON FUNCTION public.add_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text) FROM PUBLIC;


-- ACL: FUNCTION armor(bytea)

GRANT ALL ON FUNCTION public.armor(bytea) TO project_admin;


-- ACL: FUNCTION armor(bytea, text[], text[])

GRANT ALL ON FUNCTION public.armor(bytea, text[], text[]) TO project_admin;


-- ACL: FUNCTION binary_quantize(public.halfvec)

GRANT ALL ON FUNCTION public.binary_quantize(public.halfvec) TO project_admin;


-- ACL: FUNCTION binary_quantize(public.vector)

GRANT ALL ON FUNCTION public.binary_quantize(public.vector) TO project_admin;


-- ACL: FUNCTION bytea_to_text(data bytea)

GRANT ALL ON FUNCTION public.bytea_to_text(data bytea) TO project_admin;


-- ACL: FUNCTION calculate_fare(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric)

GRANT ALL ON FUNCTION public.calculate_fare(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric) TO authenticated;


-- ACL: FUNCTION calculate_fare_breakdown(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric)

GRANT ALL ON FUNCTION public.calculate_fare_breakdown(p_vehicle_type text, p_distance_km numeric, p_duration_minutes numeric, p_at_timestamp timestamp with time zone, p_waiting_minutes numeric) TO authenticated;


-- ACL: FUNCTION cosine_distance(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.cosine_distance(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION cosine_distance(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.cosine_distance(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION cosine_distance(public.vector, public.vector)

GRANT ALL ON FUNCTION public.cosine_distance(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION crypt(text, text)

GRANT ALL ON FUNCTION public.crypt(text, text) TO project_admin;


-- ACL: FUNCTION current_customer_id()

GRANT ALL ON FUNCTION public.current_customer_id() TO authenticated;


-- ACL: FUNCTION current_driver_id()

GRANT ALL ON FUNCTION public.current_driver_id() TO authenticated;


-- ACL: FUNCTION dearmor(text)

GRANT ALL ON FUNCTION public.dearmor(text) TO project_admin;


-- ACL: FUNCTION decrypt(bytea, bytea, text)

GRANT ALL ON FUNCTION public.decrypt(bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION decrypt_iv(bytea, bytea, bytea, text)

GRANT ALL ON FUNCTION public.decrypt_iv(bytea, bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION deduct_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text)

REVOKE ALL ON FUNCTION public.deduct_service_credits(p_driver_id uuid, p_amount numeric, p_order_id uuid, p_type text) FROM PUBLIC;


-- ACL: FUNCTION digest(bytea, text)

GRANT ALL ON FUNCTION public.digest(bytea, text) TO project_admin;


-- ACL: FUNCTION digest(text, text)

GRANT ALL ON FUNCTION public.digest(text, text) TO project_admin;


-- ACL: FUNCTION encrypt(bytea, bytea, text)

GRANT ALL ON FUNCTION public.encrypt(bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION encrypt_iv(bytea, bytea, bytea, text)

GRANT ALL ON FUNCTION public.encrypt_iv(bytea, bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION gen_random_bytes(integer)

GRANT ALL ON FUNCTION public.gen_random_bytes(integer) TO project_admin;


-- ACL: FUNCTION gen_random_uuid()

GRANT ALL ON FUNCTION public.gen_random_uuid() TO project_admin;


-- ACL: FUNCTION gen_salt(text)

GRANT ALL ON FUNCTION public.gen_salt(text) TO project_admin;


-- ACL: FUNCTION gen_salt(text, integer)

GRANT ALL ON FUNCTION public.gen_salt(text, integer) TO project_admin;


-- ACL: FUNCTION halfvec_accum(double precision[], public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_accum(double precision[], public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_add(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_add(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_avg(double precision[])

GRANT ALL ON FUNCTION public.halfvec_avg(double precision[]) TO project_admin;


-- ACL: FUNCTION halfvec_cmp(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_cmp(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_combine(double precision[], double precision[])

GRANT ALL ON FUNCTION public.halfvec_combine(double precision[], double precision[]) TO project_admin;


-- ACL: FUNCTION halfvec_concat(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_concat(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_eq(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_eq(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_ge(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_ge(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_gt(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_gt(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_l2_squared_distance(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_l2_squared_distance(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_le(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_le(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_lt(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_lt(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_mul(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_mul(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_ne(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_ne(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_negative_inner_product(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_negative_inner_product(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_spherical_distance(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_spherical_distance(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION halfvec_sub(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.halfvec_sub(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION hamming_distance(bit, bit)

GRANT ALL ON FUNCTION public.hamming_distance(bit, bit) TO project_admin;


-- ACL: FUNCTION hmac(bytea, bytea, text)

GRANT ALL ON FUNCTION public.hmac(bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION hmac(text, text, text)

GRANT ALL ON FUNCTION public.hmac(text, text, text) TO project_admin;


-- ACL: FUNCTION hnsw_bit_support(internal)

GRANT ALL ON FUNCTION public.hnsw_bit_support(internal) TO project_admin;


-- ACL: FUNCTION hnsw_halfvec_support(internal)

GRANT ALL ON FUNCTION public.hnsw_halfvec_support(internal) TO project_admin;


-- ACL: FUNCTION hnsw_sparsevec_support(internal)

GRANT ALL ON FUNCTION public.hnsw_sparsevec_support(internal) TO project_admin;


-- ACL: FUNCTION hnswhandler(internal)

GRANT ALL ON FUNCTION public.hnswhandler(internal) TO project_admin;


-- ACL: FUNCTION http(request public.http_request)

REVOKE ALL ON FUNCTION public.http(request public.http_request) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http(request public.http_request) TO project_admin;


-- ACL: FUNCTION http_delete(uri character varying)

REVOKE ALL ON FUNCTION public.http_delete(uri character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_delete(uri character varying) TO project_admin;


-- ACL: FUNCTION http_delete(uri character varying, content character varying, content_type character varying)

REVOKE ALL ON FUNCTION public.http_delete(uri character varying, content character varying, content_type character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_delete(uri character varying, content character varying, content_type character varying) TO project_admin;


-- ACL: FUNCTION http_get(uri character varying)

REVOKE ALL ON FUNCTION public.http_get(uri character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_get(uri character varying) TO project_admin;


-- ACL: FUNCTION http_get(uri character varying, data jsonb)

REVOKE ALL ON FUNCTION public.http_get(uri character varying, data jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_get(uri character varying, data jsonb) TO project_admin;


-- ACL: FUNCTION http_head(uri character varying)

REVOKE ALL ON FUNCTION public.http_head(uri character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_head(uri character varying) TO project_admin;


-- ACL: FUNCTION http_header(field character varying, value character varying)

GRANT ALL ON FUNCTION public.http_header(field character varying, value character varying) TO project_admin;


-- ACL: FUNCTION http_headers(VARIADIC args text[])

GRANT ALL ON FUNCTION public.http_headers(VARIADIC args text[]) TO project_admin;


-- ACL: FUNCTION http_list_curlopt()

REVOKE ALL ON FUNCTION public.http_list_curlopt() FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_list_curlopt() TO project_admin;


-- ACL: FUNCTION http_patch(uri character varying, content character varying, content_type character varying)

REVOKE ALL ON FUNCTION public.http_patch(uri character varying, content character varying, content_type character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_patch(uri character varying, content character varying, content_type character varying) TO project_admin;


-- ACL: FUNCTION http_post(uri character varying, data jsonb)

REVOKE ALL ON FUNCTION public.http_post(uri character varying, data jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_post(uri character varying, data jsonb) TO project_admin;


-- ACL: FUNCTION http_post(uri character varying, content character varying, content_type character varying)

REVOKE ALL ON FUNCTION public.http_post(uri character varying, content character varying, content_type character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_post(uri character varying, content character varying, content_type character varying) TO project_admin;


-- ACL: FUNCTION http_put(uri character varying, content character varying, content_type character varying)

REVOKE ALL ON FUNCTION public.http_put(uri character varying, content character varying, content_type character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_put(uri character varying, content character varying, content_type character varying) TO project_admin;


-- ACL: FUNCTION http_reset_curlopt()

REVOKE ALL ON FUNCTION public.http_reset_curlopt() FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_reset_curlopt() TO project_admin;


-- ACL: FUNCTION http_set_curlopt(curlopt character varying, value character varying)

REVOKE ALL ON FUNCTION public.http_set_curlopt(curlopt character varying, value character varying) FROM PUBLIC;
GRANT ALL ON FUNCTION public.http_set_curlopt(curlopt character varying, value character varying) TO project_admin;


-- ACL: FUNCTION inner_product(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.inner_product(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION inner_product(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.inner_product(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION inner_product(public.vector, public.vector)

GRANT ALL ON FUNCTION public.inner_product(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION is_approved_driver()

GRANT ALL ON FUNCTION public.is_approved_driver() TO authenticated;


-- ACL: FUNCTION is_within_service_area(p_lat double precision, p_lng double precision)

GRANT ALL ON FUNCTION public.is_within_service_area(p_lat double precision, p_lng double precision) TO authenticated;


-- ACL: FUNCTION ivfflat_bit_support(internal)

GRANT ALL ON FUNCTION public.ivfflat_bit_support(internal) TO project_admin;


-- ACL: FUNCTION ivfflat_halfvec_support(internal)

GRANT ALL ON FUNCTION public.ivfflat_halfvec_support(internal) TO project_admin;


-- ACL: FUNCTION ivfflathandler(internal)

GRANT ALL ON FUNCTION public.ivfflathandler(internal) TO project_admin;


-- ACL: FUNCTION jaccard_distance(bit, bit)

GRANT ALL ON FUNCTION public.jaccard_distance(bit, bit) TO project_admin;


-- ACL: FUNCTION l1_distance(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.l1_distance(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION l1_distance(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.l1_distance(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION l1_distance(public.vector, public.vector)

GRANT ALL ON FUNCTION public.l1_distance(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION l2_distance(public.halfvec, public.halfvec)

GRANT ALL ON FUNCTION public.l2_distance(public.halfvec, public.halfvec) TO project_admin;


-- ACL: FUNCTION l2_distance(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.l2_distance(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION l2_distance(public.vector, public.vector)

GRANT ALL ON FUNCTION public.l2_distance(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION l2_norm(public.halfvec)

GRANT ALL ON FUNCTION public.l2_norm(public.halfvec) TO project_admin;


-- ACL: FUNCTION l2_norm(public.sparsevec)

GRANT ALL ON FUNCTION public.l2_norm(public.sparsevec) TO project_admin;


-- ACL: FUNCTION l2_normalize(public.halfvec)

GRANT ALL ON FUNCTION public.l2_normalize(public.halfvec) TO project_admin;


-- ACL: FUNCTION l2_normalize(public.sparsevec)

GRANT ALL ON FUNCTION public.l2_normalize(public.sparsevec) TO project_admin;


-- ACL: FUNCTION l2_normalize(public.vector)

GRANT ALL ON FUNCTION public.l2_normalize(public.vector) TO project_admin;


-- ACL: FUNCTION pgp_armor_headers(text, OUT key text, OUT value text)

GRANT ALL ON FUNCTION public.pgp_armor_headers(text, OUT key text, OUT value text) TO project_admin;


-- ACL: FUNCTION pgp_key_id(bytea)

GRANT ALL ON FUNCTION public.pgp_key_id(bytea) TO project_admin;


-- ACL: FUNCTION pgp_pub_decrypt(bytea, bytea)

GRANT ALL ON FUNCTION public.pgp_pub_decrypt(bytea, bytea) TO project_admin;


-- ACL: FUNCTION pgp_pub_decrypt(bytea, bytea, text)

GRANT ALL ON FUNCTION public.pgp_pub_decrypt(bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION pgp_pub_decrypt(bytea, bytea, text, text)

GRANT ALL ON FUNCTION public.pgp_pub_decrypt(bytea, bytea, text, text) TO project_admin;


-- ACL: FUNCTION pgp_pub_decrypt_bytea(bytea, bytea)

GRANT ALL ON FUNCTION public.pgp_pub_decrypt_bytea(bytea, bytea) TO project_admin;


-- ACL: FUNCTION pgp_pub_decrypt_bytea(bytea, bytea, text)

GRANT ALL ON FUNCTION public.pgp_pub_decrypt_bytea(bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION pgp_pub_decrypt_bytea(bytea, bytea, text, text)

GRANT ALL ON FUNCTION public.pgp_pub_decrypt_bytea(bytea, bytea, text, text) TO project_admin;


-- ACL: FUNCTION pgp_pub_encrypt(text, bytea)

GRANT ALL ON FUNCTION public.pgp_pub_encrypt(text, bytea) TO project_admin;


-- ACL: FUNCTION pgp_pub_encrypt(text, bytea, text)

GRANT ALL ON FUNCTION public.pgp_pub_encrypt(text, bytea, text) TO project_admin;


-- ACL: FUNCTION pgp_pub_encrypt_bytea(bytea, bytea)

GRANT ALL ON FUNCTION public.pgp_pub_encrypt_bytea(bytea, bytea) TO project_admin;


-- ACL: FUNCTION pgp_pub_encrypt_bytea(bytea, bytea, text)

GRANT ALL ON FUNCTION public.pgp_pub_encrypt_bytea(bytea, bytea, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_decrypt(bytea, text)

GRANT ALL ON FUNCTION public.pgp_sym_decrypt(bytea, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_decrypt(bytea, text, text)

GRANT ALL ON FUNCTION public.pgp_sym_decrypt(bytea, text, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_decrypt_bytea(bytea, text)

GRANT ALL ON FUNCTION public.pgp_sym_decrypt_bytea(bytea, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_decrypt_bytea(bytea, text, text)

GRANT ALL ON FUNCTION public.pgp_sym_decrypt_bytea(bytea, text, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_encrypt(text, text)

GRANT ALL ON FUNCTION public.pgp_sym_encrypt(text, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_encrypt(text, text, text)

GRANT ALL ON FUNCTION public.pgp_sym_encrypt(text, text, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_encrypt_bytea(bytea, text)

GRANT ALL ON FUNCTION public.pgp_sym_encrypt_bytea(bytea, text) TO project_admin;


-- ACL: FUNCTION pgp_sym_encrypt_bytea(bytea, text, text)

GRANT ALL ON FUNCTION public.pgp_sym_encrypt_bytea(bytea, text, text) TO project_admin;


-- ACL: FUNCTION sparsevec_cmp(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_cmp(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_eq(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_eq(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_ge(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_ge(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_gt(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_gt(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_l2_squared_distance(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_l2_squared_distance(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_le(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_le(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_lt(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_lt(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_ne(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_ne(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION sparsevec_negative_inner_product(public.sparsevec, public.sparsevec)

GRANT ALL ON FUNCTION public.sparsevec_negative_inner_product(public.sparsevec, public.sparsevec) TO project_admin;


-- ACL: FUNCTION subvector(public.halfvec, integer, integer)

GRANT ALL ON FUNCTION public.subvector(public.halfvec, integer, integer) TO project_admin;


-- ACL: FUNCTION subvector(public.vector, integer, integer)

GRANT ALL ON FUNCTION public.subvector(public.vector, integer, integer) TO project_admin;


-- ACL: FUNCTION text_to_bytea(data text)

GRANT ALL ON FUNCTION public.text_to_bytea(data text) TO project_admin;


-- ACL: FUNCTION upgrade_customer_to_driver(customer_id uuid, dob date, nrc text, address text, vehicle jsonb)

REVOKE ALL ON FUNCTION public.upgrade_customer_to_driver(customer_id uuid, dob date, nrc text, address text, vehicle jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.upgrade_customer_to_driver(customer_id uuid, dob date, nrc text, address text, vehicle jsonb) TO authenticated;


-- ACL: FUNCTION urlencode(string bytea)

GRANT ALL ON FUNCTION public.urlencode(string bytea) TO project_admin;


-- ACL: FUNCTION urlencode(data jsonb)

GRANT ALL ON FUNCTION public.urlencode(data jsonb) TO project_admin;


-- ACL: FUNCTION urlencode(string character varying)

GRANT ALL ON FUNCTION public.urlencode(string character varying) TO project_admin;


-- ACL: FUNCTION vector_accum(double precision[], public.vector)

GRANT ALL ON FUNCTION public.vector_accum(double precision[], public.vector) TO project_admin;


-- ACL: FUNCTION vector_add(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_add(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_avg(double precision[])

GRANT ALL ON FUNCTION public.vector_avg(double precision[]) TO project_admin;


-- ACL: FUNCTION vector_cmp(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_cmp(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_combine(double precision[], double precision[])

GRANT ALL ON FUNCTION public.vector_combine(double precision[], double precision[]) TO project_admin;


-- ACL: FUNCTION vector_concat(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_concat(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_dims(public.halfvec)

GRANT ALL ON FUNCTION public.vector_dims(public.halfvec) TO project_admin;


-- ACL: FUNCTION vector_dims(public.vector)

GRANT ALL ON FUNCTION public.vector_dims(public.vector) TO project_admin;


-- ACL: FUNCTION vector_eq(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_eq(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_ge(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_ge(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_gt(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_gt(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_l2_squared_distance(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_l2_squared_distance(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_le(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_le(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_lt(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_lt(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_mul(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_mul(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_ne(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_ne(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_negative_inner_product(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_negative_inner_product(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_norm(public.vector)

GRANT ALL ON FUNCTION public.vector_norm(public.vector) TO project_admin;


-- ACL: FUNCTION vector_spherical_distance(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_spherical_distance(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION vector_sub(public.vector, public.vector)

GRANT ALL ON FUNCTION public.vector_sub(public.vector, public.vector) TO project_admin;


-- ACL: FUNCTION avg(public.halfvec)

GRANT ALL ON FUNCTION public.avg(public.halfvec) TO project_admin;


-- ACL: FUNCTION avg(public.vector)

GRANT ALL ON FUNCTION public.avg(public.vector) TO project_admin;


-- ACL: FUNCTION sum(public.halfvec)

GRANT ALL ON FUNCTION public.sum(public.halfvec) TO project_admin;


-- ACL: FUNCTION sum(public.vector)

GRANT ALL ON FUNCTION public.sum(public.vector) TO project_admin;


-- ACL: TABLE admins

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.admins TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.admins TO authenticated;


-- ACL: TABLE audit_logs

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.audit_logs TO anon;
GRANT SELECT,INSERT ON TABLE public.audit_logs TO authenticated;


-- ACL: TABLE customers

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.customers TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.customers TO authenticated;


-- ACL: TABLE driver_certifications

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.driver_certifications TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.driver_certifications TO authenticated;


-- ACL: SEQUENCE driver_code_seq

GRANT SELECT,USAGE ON SEQUENCE public.driver_code_seq TO anon;
GRANT SELECT,USAGE ON SEQUENCE public.driver_code_seq TO authenticated;


-- ACL: TABLE driver_risk_scores

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.driver_risk_scores TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.driver_risk_scores TO authenticated;


-- ACL: TABLE drivers

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.drivers TO anon;
GRANT SELECT,INSERT,DELETE ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.first_name

GRANT UPDATE(first_name) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.last_name

GRANT UPDATE(last_name) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.email

GRANT UPDATE(email) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.phone_number

GRANT UPDATE(phone_number) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.profile_photo_url

GRANT UPDATE(profile_photo_url) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.account_status

GRANT UPDATE(account_status) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.driver_status

GRANT UPDATE(driver_status) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.vehicle_make

GRANT UPDATE(vehicle_make) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.vehicle_model

GRANT UPDATE(vehicle_model) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.vehicle_year

GRANT UPDATE(vehicle_year) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.license_plate

GRANT UPDATE(license_plate) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.current_lat

GRANT UPDATE(current_lat) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.current_lng

GRANT UPDATE(current_lng) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.location_updated_at

GRANT UPDATE(location_updated_at) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.drivers_license_url

GRANT UPDATE(drivers_license_url) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.vehicle_registration_url

GRANT UPDATE(vehicle_registration_url) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.insurance_certificate_url

GRANT UPDATE(insurance_certificate_url) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.drivers_license_key

GRANT UPDATE(drivers_license_key) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.vehicle_registration_key

GRANT UPDATE(vehicle_registration_key) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.insurance_certificate_key

GRANT UPDATE(insurance_certificate_key) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.profile_photo_key

GRANT UPDATE(profile_photo_key) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.vehicle_type

GRANT UPDATE(vehicle_type) ON TABLE public.drivers TO authenticated;


-- ACL: COLUMN drivers.push_token

GRANT UPDATE(push_token) ON TABLE public.drivers TO authenticated;


-- ACL: TABLE earnings_transactions

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.earnings_transactions TO anon;
GRANT SELECT ON TABLE public.earnings_transactions TO authenticated;


-- ACL: TABLE inspection_centers

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inspection_centers TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inspection_centers TO authenticated;


-- ACL: TABLE library

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.library TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.library TO authenticated;


-- ACL: TABLE messages

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.messages TO anon;
GRANT SELECT,INSERT ON TABLE public.messages TO authenticated;


-- ACL: TABLE orders

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.orders TO anon;
GRANT SELECT,DELETE ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.id

GRANT UPDATE(id) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.customer_id

GRANT INSERT(customer_id),UPDATE(customer_id) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.driver_id

GRANT UPDATE(driver_id) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.status

GRANT INSERT(status),UPDATE(status) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.pickup_address

GRANT INSERT(pickup_address),UPDATE(pickup_address) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.pickup_lat

GRANT INSERT(pickup_lat),UPDATE(pickup_lat) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.pickup_lng

GRANT INSERT(pickup_lng),UPDATE(pickup_lng) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.dropoff_address

GRANT INSERT(dropoff_address),UPDATE(dropoff_address) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.dropoff_lat

GRANT INSERT(dropoff_lat),UPDATE(dropoff_lat) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.dropoff_lng

GRANT INSERT(dropoff_lng),UPDATE(dropoff_lng) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.payment_method

GRANT INSERT(payment_method),UPDATE(payment_method) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.requested_at

GRANT UPDATE(requested_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.completed_at

GRANT UPDATE(completed_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.created_at

GRANT UPDATE(created_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.updated_at

GRANT UPDATE(updated_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.order_number

GRANT UPDATE(order_number) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.driver_heading

GRANT UPDATE(driver_heading) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.driver_current_lat

GRANT UPDATE(driver_current_lat) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.driver_current_lng

GRANT UPDATE(driver_current_lng) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.estimated_arrival_minutes

GRANT UPDATE(estimated_arrival_minutes) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.distance_to_pickup_km

GRANT UPDATE(distance_to_pickup_km) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.trip_started_at

GRANT UPDATE(trip_started_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.driver_arrived_at

GRANT UPDATE(driver_arrived_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.vehicle_type

GRANT INSERT(vehicle_type),UPDATE(vehicle_type) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.accepted_at

GRANT UPDATE(accepted_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.expires_at

GRANT INSERT(expires_at),UPDATE(expires_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.cancelled_at

GRANT UPDATE(cancelled_at) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.cancelled_by

GRANT UPDATE(cancelled_by) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.trip_distance_km

GRANT INSERT(trip_distance_km),UPDATE(trip_distance_km) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.trip_duration_minutes

GRANT INSERT(trip_duration_minutes),UPDATE(trip_duration_minutes) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.actual_distance_km

GRANT UPDATE(actual_distance_km) ON TABLE public.orders TO authenticated;


-- ACL: COLUMN orders.actual_waiting_minutes

GRANT UPDATE(actual_waiting_minutes) ON TABLE public.orders TO authenticated;


-- ACL: SEQUENCE orders_order_number_seq

GRANT SELECT,USAGE ON SEQUENCE public.orders_order_number_seq TO anon;
GRANT SELECT,USAGE ON SEQUENCE public.orders_order_number_seq TO authenticated;


-- ACL: TABLE ratings

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.ratings TO anon;
GRANT SELECT,INSERT ON TABLE public.ratings TO authenticated;


-- ACL: TABLE regulatory_compliance_status

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.regulatory_compliance_status TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.regulatory_compliance_status TO authenticated;


-- ACL: TABLE report_exports

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.report_exports TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.report_exports TO authenticated;


-- ACL: TABLE safety_incidents

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.safety_incidents TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.safety_incidents TO authenticated;


-- ACL: TABLE saved_addresses

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.saved_addresses TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.saved_addresses TO authenticated;


-- ACL: TABLE service_areas

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.service_areas TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.service_areas TO authenticated;


-- ACL: TABLE service_credit_transactions

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.service_credit_transactions TO anon;
GRANT SELECT ON TABLE public.service_credit_transactions TO authenticated;


-- ACL: TABLE vehicle_classes

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vehicle_classes TO authenticated;


-- ACL: TABLE vehicle_classes_public

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vehicle_classes_public TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vehicle_classes_public TO authenticated;


-- ACL: TABLE vehicle_inspections

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vehicle_inspections TO anon;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vehicle_inspections TO authenticated;


-- ===== 20261209210000_fix-critical-account-privilege-escalation.sql =====
-- Fix critical privilege-escalation holes found in audit 28 (re-checked on
-- the restored 2go_remake project, 09-12-2026):
--   F1  any signed-in user could INSERT an admins row and pass is_admin()
--       (is_admin() ignored account_status).
--   F3  customers could write their own wallet_balance, rating, ride counters,
--       account_status/account_type/is_verified.
--   F4  drivers could self-approve (account_status), and set their own
--       service_credit_balance, earnings, rating, counters and driver_code.
--   F7  is_manager / notify_* SECURITY DEFINER functions had no search_path;
--       is_manager was executable by anon.
--
-- Approach: column-level GRANTs cannot be used on customers/drivers because the
-- admin dashboard writes the same tables as the same 'authenticated' role
-- (approvals, suspensions). Instead BEFORE triggers protect the privileged
-- columns unless the caller is an approved admin. Trigger-maintained
-- columns keep working: SECURITY DEFINER functions (order completion,
-- ratings, service credits, upgrade_customer_to_driver) run as the function
-- owner, so current_user is not 'authenticated' inside them.
--
-- Idempotent: safe to run more than once.

-- ---------------------------------------------------------------------------
-- 1. is_admin() / is_manager(): require an approved admin row.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.admins
    WHERE auth_id = (SELECT auth.uid())
      AND account_status = 'approved'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_manager(uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.admins
    WHERE auth_id = uid
      AND account_status = 'approved'
      AND role IS NOT NULL
  );
$$;

REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
REVOKE EXECUTE ON FUNCTION public.is_manager(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_manager(uuid) TO authenticated;

-- notify_* only run as triggers; pin their search_path.
ALTER FUNCTION public.notify_order_update() SET search_path = pg_catalog, public;
ALTER FUNCTION public.notify_pending_order() SET search_path = pg_catalog, public;

-- ---------------------------------------------------------------------------
-- 2. admins: self-registration stays (admin dashboard sign-up), but a new row
--    is always an unapproved, role-less application unless a manager inserts it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_admins_self_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'authenticated' AND NOT public.is_manager((SELECT auth.uid())) THEN
    NEW.account_status := 'pending';
    NEW.role := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_admins_self_insert ON public.admins;
CREATE TRIGGER guard_admins_self_insert
BEFORE INSERT ON public.admins
FOR EACH ROW EXECUTE FUNCTION public.guard_admins_self_insert();

-- Existing update guard: pin search_path and schema-qualify.
CREATE OR REPLACE FUNCTION public.guard_admins_self_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  -- Server-side roles (dashboard SQL, SECURITY DEFINER functions) and
  -- managers may change anything.
  IF current_user <> 'authenticated' OR public.is_manager((SELECT auth.uid())) THEN
    RETURN NEW;
  END IF;

  IF NEW.full_name IS DISTINCT FROM OLD.full_name
    OR NEW.email IS DISTINCT FROM OLD.email
    OR NEW.role IS DISTINCT FROM OLD.role
    OR NEW.province IS DISTINCT FROM OLD.province
    OR NEW.district IS DISTINCT FROM OLD.district
    OR NEW.account_status IS DISTINCT FROM OLD.account_status
    OR NEW.auth_id IS DISTINCT FROM OLD.auth_id
  THEN
    RAISE EXCEPTION 'Only a manager can change this field.';
  END IF;

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. customers: privileged columns are server/admin-maintained.
--    email_verified stays client-settable on INSERT: SignupScreen/OtpScreen
--    write it after InsForge auth has verified the email.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_customers_privileged_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'authenticated' OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.account_type := 'passenger';
    NEW.account_status := 'active';
    NEW.is_verified := false;
    NEW.phone_verified := false;
    NEW.rating := 0;
    NEW.total_ratings := 0;
    NEW.total_completed_rides := 0;
    NEW.total_cancelled_rides := 0;
    NEW.wallet_balance := 0;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.auth_id IS DISTINCT FROM OLD.auth_id
    OR NEW.account_type IS DISTINCT FROM OLD.account_type
    OR NEW.account_status IS DISTINCT FROM OLD.account_status
    OR NEW.is_verified IS DISTINCT FROM OLD.is_verified
    OR NEW.email_verified IS DISTINCT FROM OLD.email_verified
    OR NEW.phone_verified IS DISTINCT FROM OLD.phone_verified
    OR NEW.rating IS DISTINCT FROM OLD.rating
    OR NEW.total_ratings IS DISTINCT FROM OLD.total_ratings
    OR NEW.total_completed_rides IS DISTINCT FROM OLD.total_completed_rides
    OR NEW.total_cancelled_rides IS DISTINCT FROM OLD.total_cancelled_rides
    OR NEW.wallet_balance IS DISTINCT FROM OLD.wallet_balance
  THEN
    RAISE EXCEPTION 'This field can only be changed by 2Go.' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_customers_privileged_columns ON public.customers;
CREATE TRIGGER guard_customers_privileged_columns
BEFORE INSERT OR UPDATE ON public.customers
FOR EACH ROW EXECUTE FUNCTION public.guard_customers_privileged_columns();

-- ---------------------------------------------------------------------------
-- 4. drivers: no self-approval, no self-credited balances/earnings/ratings.
--    A rejected applicant may resubmit (rejected -> pending), matching
--    createDriverProfile() in src/services/accounts.ts.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_drivers_privileged_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'authenticated' OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.account_status := 'pending';
    NEW.driver_status := 'offline';
    NEW.rating := 0;
    NEW.total_ratings := 0;
    NEW.total_completed_rides := 0;
    NEW.total_cancelled_rides := 0;
    NEW.total_earnings := 0;
    NEW.service_credit_balance := 0;
    -- Same expression as the column default; a client-supplied code is
    -- discarded (the sequence may skip a number, which is harmless).
    NEW.driver_code := 'DRV-' || lpad(nextval('public.driver_code_seq')::text, 5, '0');
    RETURN NEW;
  END IF;

  IF NEW.account_status IS DISTINCT FROM OLD.account_status
    AND NOT (OLD.account_status = 'rejected' AND NEW.account_status = 'pending')
  THEN
    RAISE EXCEPTION 'Driver approval can only be changed by 2Go.' USING ERRCODE = '42501';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.auth_id IS DISTINCT FROM OLD.auth_id
    OR NEW.rating IS DISTINCT FROM OLD.rating
    OR NEW.total_ratings IS DISTINCT FROM OLD.total_ratings
    OR NEW.total_completed_rides IS DISTINCT FROM OLD.total_completed_rides
    OR NEW.total_cancelled_rides IS DISTINCT FROM OLD.total_cancelled_rides
    OR NEW.total_earnings IS DISTINCT FROM OLD.total_earnings
    OR NEW.service_credit_balance IS DISTINCT FROM OLD.service_credit_balance
    OR NEW.driver_code IS DISTINCT FROM OLD.driver_code
  THEN
    RAISE EXCEPTION 'This field can only be changed by 2Go.' USING ERRCODE = '42501';
  END IF;

  -- Only an approved driver may go online.
  IF NEW.driver_status = 'online' AND NEW.driver_status IS DISTINCT FROM OLD.driver_status
    AND NEW.account_status <> 'approved'
  THEN
    RAISE EXCEPTION 'Only approved drivers can go online.' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_drivers_privileged_columns ON public.drivers;
CREATE TRIGGER guard_drivers_privileged_columns
BEFORE INSERT OR UPDATE ON public.drivers
FOR EACH ROW EXECUTE FUNCTION public.guard_drivers_privileged_columns();
