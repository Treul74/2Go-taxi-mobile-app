-- Raise driver_location_max_age() to match the new adaptive location-publishing
-- policy (Audit 66). This migration MUST deploy together with the client-side
-- change to driverStore.ts's online-idle publishing policy -- they are a matched
-- pair, not two independent changes.
--
-- Why: driver_location_max_age() was 45 seconds, matching the old fixed 25s
-- heartbeat (see driver-dispatch-location.sql's original comment: "The app
-- publishes at least every 25 s while online"). The new policy publishes
-- immediately on transitions, after ~75m of movement with a 60s minimum
-- interval while moving, and otherwise only every 5 minutes while stationary
-- -- so the longest a genuinely available driver can go between publishes is
-- the 5-minute (300s) heartbeat. Leaving the freshness window at 45 seconds
-- would make every stationary online driver look dispatch-stale for most of
-- each 5-minute window, which is a real regression of dispatch availability,
-- not a cosmetic one.
--
-- 360 seconds (6 minutes) = the 300s heartbeat + a 60s margin for network/
-- processing latency and clock skew, so a driver who published right on
-- schedule is never spuriously treated as stale.
--
-- Nothing else changes: dispatch_next()'s candidate filtering, the
-- driver_dispatch_availability view, offer TTL, acceptance/decline logic and
-- the write-guard trigger on drivers.current_lat/current_lng are untouched --
-- they all call this one function, so widening its return value is the only
-- edit needed anywhere in the database to apply the new freshness budget.
CREATE OR REPLACE FUNCTION public.driver_location_max_age()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT interval '360 seconds' $$;

COMMENT ON FUNCTION public.driver_location_max_age() IS
  'A driver location older than this (server time) is not dispatchable. The app publishes immediately on state transitions, after ~75m of movement (60s min interval), and otherwise at least every 5 minutes while online and stationary.';
