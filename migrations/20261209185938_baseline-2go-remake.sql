-- Migration baseline for the 2go_remake InsForge project (09-12-2026).
--
-- The live schema was not built from this repo's migration files: it was
-- restored from a pg_dump of the old 2go_Taxi project (which had ~20 more
-- migrations than the repo ever held), then patched by
-- 20261209210000_fix-critical-account-privilege-escalation.sql via db import.
-- The old files are kept as history in backend/db/migrations-archive/ and the
-- full schema this baseline represents is in
-- backend/db/baseline/20261209_2go-remake-public-schema.sql (reference only).
--
-- This migration creates NOTHING. It only asserts that the objects the app and
-- later migrations depend on exist, so it fails loudly if it is ever applied to
-- a database that does not match the baseline (e.g. an empty project).
-- Applying it records version 20261209185938 as the start of the history; every
-- later migration must have a newer version.

DO $baseline$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_name text;
BEGIN
  -- Tables and view
  FOREACH v_name IN ARRAY ARRAY[
    'admins','audit_logs','customers','driver_certifications','driver_risk_scores',
    'drivers','earnings_transactions','inspection_centers','library','messages',
    'orders','ratings','regulatory_compliance_status','report_exports',
    'safety_incidents','saved_addresses','service_areas',
    'service_credit_transactions','vehicle_classes','vehicle_inspections',
    'vehicle_classes_public'
  ] LOOP
    IF to_regclass('public.' || v_name) IS NULL THEN
      v_missing := v_missing || ('relation ' || v_name);
    END IF;
  END LOOP;

  -- Functions
  FOREACH v_name IN ARRAY ARRAY[
    'public.is_admin()','public.is_manager(uuid)','public.is_approved_driver()',
    'public.current_driver_id()','public.current_customer_id()',
    'public.handle_order_acceptance()','public.handle_order_completion()',
    'public.handle_order_creation_fare()','public.validate_order_service_area()',
    'public.notify_order_update()','public.notify_pending_order()',
    'public.get_minimum_service_credit_balance()',
    'public.add_service_credits(uuid,numeric,uuid,text)',
    'public.deduct_service_credits(uuid,numeric,uuid,text)',
    'public.guard_customers_privileged_columns()',
    'public.guard_drivers_privileged_columns()',
    'public.guard_admins_self_insert()','public.guard_admins_self_update()'
  ] LOOP
    IF to_regprocedure(v_name) IS NULL THEN
      v_missing := v_missing || ('function ' || v_name);
    END IF;
  END LOOP;

  -- Triggers on orders / drivers / customers / admins
  FOREACH v_name IN ARRAY ARRAY[
    'orders.order_acceptance_fee_trigger','orders.order_area_validation_trigger',
    'orders.order_completion_trigger','orders.order_creation_fare_trigger',
    'orders.order_pending_broadcast_trigger','orders.order_realtime_trigger',
    'orders.update_orders_updated_at',
    'drivers.guard_drivers_privileged_columns','customers.guard_customers_privileged_columns',
    'admins.guard_admins_self_insert','admins.guard_admins_self_update'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgrelid = to_regclass('public.' || split_part(v_name, '.', 1))
        AND t.tgname = split_part(v_name, '.', 2)
        AND NOT t.tgisinternal
    ) THEN
      v_missing := v_missing || ('trigger ' || v_name);
    END IF;
  END LOOP;

  -- Order RLS policies
  FOREACH v_name IN ARRAY ARRAY[
    'admins_manage_orders','customers_cancel_own_orders','customers_insert_own_orders',
    'customers_select_own_orders','drivers_accept_pending_orders','drivers_complete_orders',
    'drivers_select_own_orders','drivers_select_pending_orders','drivers_update_active_orders'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'orders' AND policyname = v_name
    ) THEN
      v_missing := v_missing || ('policy orders.' || v_name);
    END IF;
  END LOOP;

  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.orders'::regclass) THEN
    v_missing := v_missing || 'RLS disabled on orders'::text;
  END IF;

  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'Database does not match the 2go_remake baseline. Missing: %',
      array_to_string(v_missing, ', ');
  END IF;
END
$baseline$;
