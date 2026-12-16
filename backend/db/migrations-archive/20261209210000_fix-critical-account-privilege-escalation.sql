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
