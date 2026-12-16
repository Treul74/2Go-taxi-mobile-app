-- Phase 2: move dispatch-sweep and expire-stale-orders off InsForge Edge
-- Function cron schedules onto native PostgreSQL pg_cron scheduling.
-- See audit_reports/63 (the usage audit that triggered this) and
-- audit_reports/64 (this migration's own audit) for full context.
--
-- *** NOT YET APPLIED AS OF AUTHORING. DO NOT RUN `insforge db migrations
-- up` AGAINST THIS FILE UNTIL ALL THREE OF THE FOLLOWING ARE CONFIRMED ***
-- (none could be confirmed while writing this migration: 2go_remake is
-- currently paused for usage_limit_exceeded, so no live query could run):
--
--   1. pg_cron is actually available and installable:
--        SELECT name, default_version, installed_version
--        FROM pg_available_extensions WHERE name = 'pg_cron';
--      If this returns no row, pg_cron is not offered on this InsForge
--      plan/instance at all -- stop, do not attempt a workaround.
--
--   2. cron.database_name matches the database this migration runs against
--      (pg_cron executes scheduled SQL against ONE server-wide database,
--      set outside any single tenant's control):
--        SHOW cron.database_name;
--      If it does NOT match this project's app database, the two
--      `cron.schedule(...)` calls below must be changed to
--      `cron.schedule_in_database(job_name, schedule, command, database,
--      username, active)` (pg_cron >= 1.5) naming this database explicitly,
--      or the jobs will silently run against the wrong database and do
--      nothing useful here.
--
--   3. The role that will apply this migration already holds EXECUTE on
--      public.dispatch_sweep() (REVOKEd from PUBLIC/anon/authenticated in
--      migrations/20261210044646_sequential-driver-dispatch.sql) -- true if
--      it is the same owning/admin role `insforge db migrations up` normally
--      runs as. cron.schedule() runs the job as whichever role calls it, so
--      if a different, lower-privileged role ever applies migrations on
--      this project, grant EXECUTE on both functions to that role first.
--
-- Business logic is NOT changed by this migration. dispatch_sweep(),
-- dispatch_next() and abandoned_trip_sweep() are untouched -- still the
-- exact same SQL, same 20-second offer TTL, same 3-minute search window,
-- same 15-minute/4-hour abandoned-trip thresholds. The only new thing is
-- public.expire_stale_orders() below, which is a direct SQL wrap of the
-- former expire-stale-orders Edge Function's one UPDATE statement -- same
-- predicate, same expired_reason value, zero behaviour change.
--
-- Preserves both existing intervals exactly, per the task that authored
-- this migration: dispatch-sweep every 5 seconds, expire-stale-orders every
-- 60 seconds. pg_cron's sub-minute "N seconds" schedule string was added in
-- pg_cron 1.4 -- confirm installed_version >= 1.4 before applying, or the
-- 5-second job will fail to schedule (60 seconds works on any pg_cron
-- version via plain crontab syntax '* * * * *' too, as a fallback).

-- ---------------------------------------------------------------------------
-- 1. Extension
-- ---------------------------------------------------------------------------
-- No-op if already installed. If this errors, pg_cron is not available here
-- -- stop and report; do not substitute another scheduler.
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- ---------------------------------------------------------------------------
-- 2. Wrap the expire-stale-orders edge function's one statement as a SQL
--    function, matching this project's existing sweep pattern
--    (dispatch_sweep(), abandoned_trip_sweep()). Identical predicate and
--    identical written columns to functions/expire-stale-orders.ts -- no
--    behaviour change, just a native caller instead of an HTTP one.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.expire_stale_orders()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.orders
  SET status = 'expired', expired_reason = 'no_drivers_available'
  WHERE status = 'pending'
    AND expires_at < now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.expire_stale_orders() IS
  'Native-scheduling replacement for the former expire-stale-orders Edge Function. Same predicate (status=pending AND expires_at<now()) and same expired_reason value. Intended to run every 60 s via pg_cron job "expire-stale-orders", not an InsForge Edge Function schedule.';

REVOKE EXECUTE ON FUNCTION public.expire_stale_orders() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Native schedules -- preserve existing intervals exactly
-- ---------------------------------------------------------------------------
-- cron.schedule() runs the job as whichever role calls it (see precondition
-- 3 above). If cron.database_name (precondition 2) does not match this
-- database, replace these two calls with cron.schedule_in_database(...)
-- naming this database explicitly instead.
SELECT cron.schedule(
  'dispatch-sweep',
  '5 seconds',
  $$SELECT public.dispatch_sweep();$$
);

SELECT cron.schedule(
  'expire-stale-orders',
  '60 seconds',
  $$SELECT public.expire_stale_orders();$$
);

-- ---------------------------------------------------------------------------
-- 4. Deliberately NOT done here
-- ---------------------------------------------------------------------------
-- This migration does NOT disable the InsForge Edge Function schedules
-- (dispatch-sweep, expire-stale-orders) -- that is a CLI-level operation
-- (`insforge schedules disable|delete`), not a SQL migration, and doing it
-- before the two cron.job rows above are confirmed to actually be running
-- and producing correct results (cron.job_run_details) would risk a window
-- with nothing dispatching or expiring orders at all. Disable the old
-- schedules only as a separate, manually-verified step -- see
-- audit_reports/64 §7 (safe cutover runbook) -- after both jobs show
-- succeeded runs in cron.job_run_details and a live order has been observed
-- being dispatched/expired by the native path.
--
-- This migration also does NOT grant anything on the `cron` schema to
-- anon/authenticated. Mobile clients must never be able to read or manage
-- cron jobs; verify after applying with:
--   SELECT has_schema_privilege('authenticated', 'cron', 'USAGE');  -- expect false
--   SELECT has_schema_privilege('anon', 'cron', 'USAGE');           -- expect false
