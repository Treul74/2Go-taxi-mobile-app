-- Account deletion with a 14-day grace period, plus in-app support tickets.
--
-- Store requirements this satisfies:
--   * Apple 5.1.1(v) / Google Play: users can start account deletion inside
--     the app (and, for Play, from a public web page -- see the
--     `account-deletion` edge function, which calls the same RPC).
--   * Deletion really deletes (not a deactivation): after 14 days the auth
--     user, customer/driver rows, saved places, ratings, sent chat messages,
--     delivery recipient details and driver documents are removed.
--     Completed order records are kept, anonymised (customer_id/driver_id
--     set to NULL by the existing FKs), for financial/tax records -- this is
--     disclosed in the Privacy Policy.
--   * Signing back in during the 14 days cancels the request
--     (cancel_account_deletion(), called by the app after sign-in).
--   * Apple 1.2 / support contact: support_tickets lets users report ride,
--     payment, account and safety problems (including reporting another
--     user from chat) from inside the app.

-- ---------------------------------------------------------------------------
-- 1. Deletion requests
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  auth_id        uuid PRIMARY KEY,
  customer_id    uuid,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  scheduled_for  timestamptz NOT NULL,
  reason         text,
  source         text NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'web'))
);

ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;

-- Users may read their own pending request; all writes go through RPCs.
REVOKE ALL ON public.account_deletion_requests FROM anon, authenticated;
GRANT SELECT ON public.account_deletion_requests TO authenticated;

DROP POLICY IF EXISTS account_deletion_requests_select_own ON public.account_deletion_requests;
CREATE POLICY account_deletion_requests_select_own
  ON public.account_deletion_requests FOR SELECT TO authenticated
  USING (auth_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS account_deletion_requests_admin_read ON public.account_deletion_requests;
CREATE POLICY account_deletion_requests_admin_read
  ON public.account_deletion_requests FOR SELECT TO authenticated
  USING (public.is_admin());

-- ---------------------------------------------------------------------------
-- 2. request_account_deletion(p_reason, p_source)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_account_deletion(p_reason text DEFAULT NULL, p_source text DEFAULT 'app')
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_customer_id uuid;
  v_scheduled timestamptz := now() + interval '14 days';
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '28000';
  END IF;

  SELECT id INTO v_customer_id FROM public.customers WHERE auth_id = v_uid;

  -- Refuse while a ride/delivery is in progress, as customer or as driver.
  IF EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.status IN ('pending', 'accepted', 'in_progress')
      AND (
        o.customer_id = v_customer_id
        OR o.driver_id IN (SELECT d.id FROM public.drivers d WHERE d.auth_id = v_uid)
      )
  ) THEN
    RAISE EXCEPTION 'Finish or cancel your current trip before deleting your account.'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.account_deletion_requests (auth_id, customer_id, scheduled_for, reason, source)
  VALUES (v_uid, v_customer_id, v_scheduled, left(p_reason, 500),
          CASE WHEN p_source = 'web' THEN 'web' ELSE 'app' END)
  ON CONFLICT (auth_id) DO UPDATE
    SET requested_at = now(),
        scheduled_for = EXCLUDED.scheduled_for,
        reason = EXCLUDED.reason,
        source = EXCLUDED.source;

  -- A driver who asks to leave should stop receiving requests right away.
  UPDATE public.drivers SET driver_status = 'offline'
  WHERE auth_id = v_uid AND driver_status = 'online';

  RETURN v_scheduled;
END;
$$;

REVOKE ALL ON FUNCTION public.request_account_deletion(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_account_deletion(text, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. cancel_account_deletion() -- called by the app after every sign-in.
--    Returns true when a pending request was cancelled.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_account_deletion()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM public.account_deletion_requests WHERE auth_id = auth.uid();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_account_deletion() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_account_deletion() TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. due_account_deletions() -- storage keys of accounts due for purge, so
--    the sweep function can remove uploaded files before purging rows.
--    Service (API key) only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.due_account_deletions()
RETURNS TABLE (auth_id uuid, storage_keys text[])
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT r.auth_id,
         array_remove(ARRAY[
           c.profile_photo_key,
           d.profile_photo_key,
           d.drivers_license_key,
           d.vehicle_registration_key,
           d.insurance_certificate_key
         ], NULL)
  FROM public.account_deletion_requests r
  LEFT JOIN public.customers c ON c.auth_id = r.auth_id
  LEFT JOIN public.drivers d ON d.auth_id = r.auth_id
  WHERE r.scheduled_for <= now();
$$;

REVOKE ALL ON FUNCTION public.due_account_deletions() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. purge_account(p_auth_id) -- permanently removes one account's data.
--    Service (API key) only; re-checks the request is still due so a
--    sign-in that cancelled it moments earlier always wins.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.purge_account(p_auth_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_customer_ids uuid[];
  v_driver_ids uuid[];
BEGIN
  PERFORM 1 FROM public.account_deletion_requests
  WHERE auth_id = p_auth_id AND scheduled_for <= now()
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT coalesce(array_agg(id), '{}') INTO v_customer_ids FROM public.customers WHERE auth_id = p_auth_id;
  SELECT coalesce(array_agg(id), '{}') INTO v_driver_ids FROM public.drivers WHERE auth_id = p_auth_id;

  -- Chat messages the user sent (content they shared with others).
  DELETE FROM public.messages
  WHERE sender_id = ANY (v_customer_ids || v_driver_ids || ARRAY[p_auth_id]);

  -- Recipient names/phones the user entered for their deliveries.
  DELETE FROM public.delivery_details dd
  USING public.orders o
  WHERE dd.order_id = o.id AND o.customer_id = ANY (v_customer_ids);

  DELETE FROM public.support_tickets WHERE auth_id = p_auth_id;

  -- Driver rows cascade to documents, offers, earnings, credits, ratings.
  -- Customer rows cascade to saved addresses and ratings. Orders keep an
  -- anonymised record (FKs are ON DELETE SET NULL).
  DELETE FROM public.drivers WHERE auth_id = p_auth_id;
  DELETE FROM public.customers WHERE auth_id = p_auth_id;

  DELETE FROM auth.users WHERE id = p_auth_id;

  DELETE FROM public.account_deletion_requests WHERE auth_id = p_auth_id;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_account(uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Support tickets
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.support_tickets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_id      uuid NOT NULL DEFAULT auth.uid(),
  customer_id  uuid,
  category     text NOT NULL CHECK (category IN ('ride', 'payment', 'account', 'safety', 'delivery', 'report_user', 'other')),
  topic        text,
  order_id     uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  message      text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_tickets_auth_id_idx ON public.support_tickets (auth_id, created_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_status_idx ON public.support_tickets (status, created_at DESC);

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.support_tickets FROM anon, authenticated;
GRANT SELECT ON public.support_tickets TO authenticated;
GRANT INSERT (customer_id, category, topic, order_id, message) ON public.support_tickets TO authenticated;
GRANT UPDATE (status, updated_at) ON public.support_tickets TO authenticated;

DROP POLICY IF EXISTS support_tickets_insert_own ON public.support_tickets;
CREATE POLICY support_tickets_insert_own
  ON public.support_tickets FOR INSERT TO authenticated
  WITH CHECK (
    auth_id = (SELECT auth.uid())
    AND (customer_id IS NULL OR customer_id IN (SELECT c.id FROM public.customers c WHERE c.auth_id = (SELECT auth.uid())))
  );

DROP POLICY IF EXISTS support_tickets_select_own ON public.support_tickets;
CREATE POLICY support_tickets_select_own
  ON public.support_tickets FOR SELECT TO authenticated
  USING (auth_id = (SELECT auth.uid()) OR public.is_admin());

-- Only admins change ticket status (from the admin dashboard).
DROP POLICY IF EXISTS support_tickets_admin_update ON public.support_tickets;
CREATE POLICY support_tickets_admin_update
  ON public.support_tickets FOR UPDATE TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP TRIGGER IF EXISTS update_support_tickets_updated_at ON public.support_tickets;
CREATE TRIGGER update_support_tickets_updated_at
  BEFORE UPDATE ON public.support_tickets
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
