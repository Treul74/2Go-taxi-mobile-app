-- Phase 1A: persistent, server-verified driver locations (Audit 30 §15.1, §18).
--
-- Reuses drivers.current_lat / current_lng / location_updated_at, which existed
-- but were never written. After this migration:
--   * Drivers can no longer write those columns directly (column grants revoked).
--   * The only write path is update_driver_location(), which checks the caller
--     is an approved, online driver, validates coordinates, and stamps
--     location_updated_at with server time.
--   * Going offline (or losing approval) clears the location, so a stale fix can
--     never make a driver look dispatchable.
--   * driver_dispatch_availability exposes, per driver, exactly what the
--     dispatcher needs: approval, online, coordinates, freshness, busy.
--
-- Service credits: not touched. Order security guard: not touched.

-- ---------------------------------------------------------------------------
-- 1. Columns and grants
-- ---------------------------------------------------------------------------
-- Device time of the GPS fix, used ONLY to drop out-of-order updates from the
-- same device. Never used for freshness (that is location_updated_at, server time).
ALTER TABLE public.drivers ADD COLUMN IF NOT EXISTS location_captured_at timestamptz;

COMMENT ON COLUMN public.drivers.location_updated_at IS
  'Server time of the last accepted location update (update_driver_location). NULL while offline.';
COMMENT ON COLUMN public.drivers.location_captured_at IS
  'Device time of the last accepted GPS fix. Only used to reject out-of-order updates.';

REVOKE UPDATE (current_lat, current_lng, location_updated_at) ON public.drivers FROM authenticated;

-- ---------------------------------------------------------------------------
-- 2. Single source of truth for location freshness
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.driver_location_max_age()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT interval '45 seconds' $$;

COMMENT ON FUNCTION public.driver_location_max_age() IS
  'A driver location older than this (server time) is not dispatchable. The app publishes at least every 25 s while online.';

-- ---------------------------------------------------------------------------
-- 3. The write path
-- ---------------------------------------------------------------------------
-- Returns a result code instead of raising, so the app can react without
-- parsing error text:
--   OK            location stored
--   STALE         an equal-or-newer fix from this device is already stored
--   NOT_ONLINE    driver is offline: nothing stored (go online first)
--   NOT_APPROVED  driver account is not approved
--   NOT_DRIVER    caller has no driver profile
--   INVALID       coordinates out of range
CREATE OR REPLACE FUNCTION public.update_driver_location(
  p_lat double precision,
  p_lng double precision,
  p_captured_at timestamptz DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_driver_id uuid := public.current_driver_id();
  v_driver record;
BEGIN
  IF v_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  IF p_lat IS NULL OR p_lng IS NULL
     OR p_lat = 'NaN'::double precision OR p_lng = 'NaN'::double precision
     OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
     OR (p_lat = 0 AND p_lng = 0) THEN
    RETURN 'INVALID';
  END IF;

  SELECT account_status, driver_status, location_captured_at
  INTO v_driver
  FROM public.drivers
  WHERE id = v_driver_id
  FOR UPDATE;

  IF v_driver.account_status <> 'approved' THEN
    RETURN 'NOT_APPROVED';
  END IF;

  IF v_driver.driver_status <> 'online' THEN
    RETURN 'NOT_ONLINE';
  END IF;

  -- Out-of-order delivery (e.g. a retried request arriving after a newer
  -- one). A device clock that jumped back by more than 5 minutes is treated as
  -- a clock change, not a stale fix, so the driver can't get stuck.
  IF p_captured_at IS NOT NULL AND v_driver.location_captured_at IS NOT NULL
     AND p_captured_at <= v_driver.location_captured_at
     AND v_driver.location_captured_at - p_captured_at < interval '5 minutes' THEN
    RETURN 'STALE';
  END IF;

  UPDATE public.drivers
  SET current_lat = p_lat,
      current_lng = p_lng,
      location_updated_at = now(),
      location_captured_at = p_captured_at
  WHERE id = v_driver_id;

  RETURN 'OK';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.update_driver_location(double precision, double precision, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_driver_location(double precision, double precision, timestamptz) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. Going offline / losing approval invalidates the location
-- ---------------------------------------------------------------------------
-- Covers every path that changes driver_status/account_status: the app's
-- setDriverStatus(), the admin dashboard, and server code.
CREATE OR REPLACE FUNCTION public.clear_driver_location_when_unavailable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.driver_status <> 'online' OR NEW.account_status <> 'approved' THEN
    NEW.current_lat := NULL;
    NEW.current_lng := NULL;
    NEW.location_updated_at := NULL;
    NEW.location_captured_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS clear_driver_location_when_unavailable ON public.drivers;
CREATE TRIGGER clear_driver_location_when_unavailable
BEFORE UPDATE OF driver_status, account_status ON public.drivers
FOR EACH ROW EXECUTE FUNCTION public.clear_driver_location_when_unavailable();

-- Locations stored before this migration (none expected) are not trustworthy.
UPDATE public.drivers
SET current_lat = NULL, current_lng = NULL, location_updated_at = NULL, location_captured_at = NULL
WHERE current_lat IS NOT NULL OR current_lng IS NOT NULL OR location_updated_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. Dispatch readiness
-- ---------------------------------------------------------------------------
-- security_invoker: callers only see the driver rows their RLS allows (a
-- driver: themself; an approved admin: everyone). Server-side dispatch
-- functions run as the owner and see all rows.
CREATE OR REPLACE VIEW public.driver_dispatch_availability
WITH (security_invoker = true)
AS
SELECT
  d.id AS driver_id,
  d.vehicle_type,
  d.account_status,
  d.driver_status,
  d.current_lat,
  d.current_lng,
  d.location_updated_at,
  extract(epoch FROM (now() - d.location_updated_at))::integer AS location_age_seconds,
  (d.location_updated_at IS NOT NULL
     AND d.location_updated_at > now() - public.driver_location_max_age()) AS has_fresh_location,
  EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.driver_id = d.id AND o.status IN ('accepted', 'in_progress')
  ) AS has_active_trip,
  (d.account_status = 'approved'
     AND d.driver_status = 'online'
     AND d.current_lat IS NOT NULL
     AND d.location_updated_at > now() - public.driver_location_max_age()
     AND NOT EXISTS (
       SELECT 1 FROM public.orders o
       WHERE o.driver_id = d.id AND o.status IN ('accepted', 'in_progress')
     )) AS is_available
FROM public.drivers d;

COMMENT ON VIEW public.driver_dispatch_availability IS
  'Per-driver dispatch readiness. is_available = approved + online + fresh location + no active trip. Service-credit eligibility is checked by the dispatcher, not here.';

REVOKE ALL ON public.driver_dispatch_availability FROM PUBLIC, anon;
GRANT SELECT ON public.driver_dispatch_availability TO authenticated;

-- Candidate lookups filter on these first.
CREATE INDEX IF NOT EXISTS idx_drivers_dispatch_candidates
ON public.drivers (vehicle_type, location_updated_at)
WHERE driver_status = 'online' AND account_status = 'approved';

CREATE INDEX IF NOT EXISTS idx_orders_driver_active
ON public.orders (driver_id)
WHERE status IN ('accepted', 'in_progress');
