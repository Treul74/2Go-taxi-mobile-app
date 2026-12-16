-- Record the delivery order_type discriminator and delivery_details table.
--
-- These objects were already applied directly against the live 2go_remake
-- database, outside this migration history (confirmed: not present in
-- system.custom_migrations, not present in any file under migrations/
-- before this one, yet live on orders/delivery_details exactly as written
-- below). This migration adds nothing new to the live database -- it only
-- records that history, so:
--   (a) a fresh environment provisioned from this folder ends up with the
--       same orders.order_type / delivery_details structure as production,
--       and
--   (b) no later migration accidentally tries to (re)create these same
--       objects and fails because they already exist.
--
-- Every statement below is written to be safe to re-run against a database
-- that already has these objects -- IF NOT EXISTS for the column and table,
-- DROP ... IF EXISTS + CREATE for the constraint and the three policies --
-- matching this repo's own existing idempotency convention (see
-- migrations/20261210090000_driver-cancellation-reassignment.sql's
-- orders_cancellation_reason_check / order_driver_cancellations policies).
-- Column types, the default, the CHECK list, the table's columns/PK/FK, and
-- every policy's USING/WITH CHECK clause below match the live database
-- exactly, read back via get-table-schema and pg_get_constraintdef --
-- nothing here is a guess.
--
-- Not touched: vehicle_type, vehicle_classes, dispatch_next()/dispatch_sweep(),
-- calculate_fare_breakdown(), guard_order_changes(), any existing Taxi
-- column, function, trigger, or RLS policy. order_type defaults existing
-- rows to 'ride', matching the live column's own default -- the 139
-- existing orders are unaffected.

-- ---------------------------------------------------------------------------
-- 1. orders.order_type -- service discriminator (ride vs. delivery)
-- ---------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS order_type text NOT NULL DEFAULT 'ride';

COMMENT ON COLUMN public.orders.order_type IS
  'Service discriminator: ride (Taxi) or delivery (cargo). Set once at creation; guard_order_changes() does not allow it to change afterwards.';

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_order_type_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_order_type_check
  CHECK (order_type IN ('ride', 'delivery'));

-- ---------------------------------------------------------------------------
-- 2. delivery_details -- 1:1 with orders, created only for order_type = 'delivery'
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.delivery_details (
  order_id uuid PRIMARY KEY REFERENCES public.orders (id) ON DELETE CASCADE,
  recipient_name text,
  recipient_phone text,
  package_note text,
  pickup_comment text,
  dropoff_comment text,
  courier_tier text,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.delivery_details IS
  'Delivery-only fields for an orders row with order_type = ''delivery'' (recipient contact, package note, pickup/drop-off comments, courier tier). 1:1 with orders; never created for a ride.';

ALTER TABLE public.delivery_details ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customers_select_own_delivery_details ON public.delivery_details;
CREATE POLICY customers_select_own_delivery_details ON public.delivery_details
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = delivery_details.order_id
        AND o.customer_id = public.current_customer_id()
        AND o.order_type = 'delivery'
    )
  );

DROP POLICY IF EXISTS drivers_select_assigned_delivery_details ON public.delivery_details;
CREATE POLICY drivers_select_assigned_delivery_details ON public.delivery_details
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = delivery_details.order_id
        AND o.driver_id = public.current_driver_id()
        AND o.order_type = 'delivery'
    )
  );

DROP POLICY IF EXISTS admins_manage_delivery_details ON public.delivery_details;
CREATE POLICY admins_manage_delivery_details ON public.delivery_details
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---------------------------------------------------------------------------
-- 3. Table-level privileges -- permission model
-- ---------------------------------------------------------------------------
-- Table-level GRANTs decide which roles may attempt a given command at all;
-- the three RLS policies above decide which *rows* that attempt actually
-- sees or affects. Both layers matter: without this section, the table
-- (freshly created) would keep Postgres' default PUBLIC-inherited
-- privileges, which is broader than any other order-adjacent table in this
-- schema has (compare order_driver_cancellations, which this migration's
-- own header cites, and which explicitly revokes down to SELECT-only).
--
-- REVOKE first, from PUBLIC and anon: removes every privilege an
-- unauthenticated caller or the implicit PUBLIC role could otherwise have
-- on this table. A delivery's recipient contact and package note are
-- exactly the kind of data AGENTS.md's recipient-contact-privacy concern is
-- about -- anon must never be able to even attempt a read.
--
-- GRANT next, to authenticated only: SELECT, INSERT, UPDATE, DELETE are the
-- commands the application's own authenticated roles (a customer, an
-- assigned driver, or an admin) can ever need to run against this table.
-- This grant does not by itself let a customer or driver see or change
-- anyone's row -- it only makes the command available to the role; RLS
-- (already enabled above) is what actually gates it per row:
--   * customers_select_own_delivery_details and
--     drivers_select_assigned_delivery_details are SELECT-only policies --
--     an ordinary customer or driver has no INSERT/UPDATE/DELETE policy on
--     this table at all, so those commands are denied by RLS's
--     default-deny-when-no-policy-matches behaviour for every row,
--     regardless of this table-level GRANT. Customer and assigned-driver
--     access is therefore SELECT-only in effect, enforced by RLS, not by
--     the GRANT.
--   * admins_manage_delivery_details is the only FOR ALL policy, and it is
--     gated on public.is_admin() (defined as SELECT EXISTS (... WHERE
--     auth_id = auth.uid() AND account_status = 'approved') -- see
--     audit_reports/55) -- so only an approved admin's row in `admins` can
--     ever satisfy it. INSERT/UPDATE/DELETE are therefore only actually
--     possible for an approved admin, or for the application's own
--     customer-scoped insert path once one exists (which would need its
--     own dedicated INSERT policy -- none exists yet, so today even the
--     owning customer cannot write their own delivery_details row; this is
--     unchanged by this migration and is a known follow-up, not addressed
--     here).
REVOKE ALL ON public.delivery_details FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.delivery_details TO authenticated;
