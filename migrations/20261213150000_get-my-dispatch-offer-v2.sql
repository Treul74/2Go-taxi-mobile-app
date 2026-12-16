-- ---------------------------------------------------------------------------
-- get_my_dispatch_offer_v2(): adds order_type to the driver's offer poll
--
-- The driver app polls get_my_dispatch_offer() every 4 seconds (OFFER_POLL_MS,
-- src/state/driverStore.ts) to read its own open dispatch_offers row. Now
-- that orders.order_type ('ride' | 'delivery') exists, the driver needs to
-- tell a Taxi request from a Delivery one.
--
-- Why a new _v2 function instead of changing get_my_dispatch_offer() itself
-- --------------------------------------------------------------------------
-- PostgreSQL refuses `CREATE OR REPLACE FUNCTION` on a TABLE-returning
-- function when the column list changes ("cannot change return type of
-- existing function ... use DROP FUNCTION first"). Dropping and recreating
-- it would break every driver app build still calling the old 14-column
-- shape mid-rollout. get_my_dispatch_offer() is therefore left completely
-- untouched by this migration -- get_my_dispatch_offer_v2() is a new,
-- parallel function the driver app can switch to on its own schedule; the
-- old one keeps working for as long as anything still calls it.
--
-- What changed and what did not
-- --------------------------------------------------------------------------
-- Body copied verbatim from the live get_my_dispatch_offer() (read via
-- pg_get_functiondef immediately before writing this migration), with
-- exactly one addition: `o.order_type` appended as the 15th output column
-- (requirement 3). Everything else is identical:
--   - Same WHERE clause (f.driver_id = current_driver_id(), f.status =
--     'offered', f.expires_at > now(), o.status = 'pending', o.driver_id IS
--     NULL), same LIMIT 1 -- this function only ever reads the driver's own
--     current offer. It does not touch dispatch_offers, orders, or any
--     dispatch/accept/decline function, so offer expiry and the sequential
--     dispatch engine (dispatch_next/dispatch_sweep/accept_dispatch_offer/
--     decline_dispatch_offer) are unaffected (requirements 4 and 9) -- none
--     of them are modified by this migration.
--   - `o.payment_method` is carried through unchanged -- it already reads
--     the order's real payment method (the driver-app UI hardcoding "Cash"
--     instead of using this existing field, flagged in
--     audit_reports/54_cargo-delivery-frontend-architecture-audit.md, is a
--     frontend bug, not a backend one, and is out of scope here per "do not
--     modify driver UI in this task" -- requirement 5 is satisfied by this
--     function simply not breaking what was already correct).
--   - No join to delivery_details anywhere in this function, same as the
--     original -- recipient_name/recipient_phone/package_note/pickup_
--     comment/dropoff_comment/courier_tier are never read here, so an
--     unassigned driver polling this offer cannot see them before accepting
--     (requirement 6). Once accepted, orders.driver_id is set to that
--     driver, and only then does the existing
--     drivers_select_assigned_delivery_details RLS policy (unchanged,
--     migrations/20261213120000) let that specific driver SELECT the
--     delivery_details row directly -- full delivery details stay
--     protected by that policy exactly as before (requirement 7).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_my_dispatch_offer_v2()
RETURNS TABLE(
  offer_id uuid,
  order_id uuid,
  seconds_remaining integer,
  pickup_distance_km numeric,
  pickup_address text,
  pickup_lat double precision,
  pickup_lng double precision,
  dropoff_address text,
  dropoff_lat double precision,
  dropoff_lng double precision,
  fare_amount numeric,
  vehicle_type text,
  payment_method text,
  customer_first_name text,
  customer_rating numeric,
  order_type text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT f.id, o.id,
         greatest(ceil(extract(epoch FROM (f.expires_at - now()))), 0)::integer,
         f.pickup_distance_km,
         o.pickup_address, o.pickup_lat, o.pickup_lng,
         o.dropoff_address, o.dropoff_lat, o.dropoff_lng,
         o.fare_amount, o.vehicle_type, o.payment_method,
         c.first_name, c.rating,
         o.order_type
  FROM public.dispatch_offers f
  JOIN public.orders o ON o.id = f.order_id
  LEFT JOIN public.customers c ON c.id = o.customer_id
  WHERE f.driver_id = public.current_driver_id()
    AND f.status = 'offered'
    AND f.expires_at > now()
    AND o.status = 'pending'
    AND o.driver_id IS NULL
  LIMIT 1
$function$;

COMMENT ON FUNCTION public.get_my_dispatch_offer_v2() IS
  'Versioned successor to get_my_dispatch_offer(): same offer row, plus order_type (''ride''|''delivery'') so the driver app can distinguish a Taxi request from a Delivery one. Never joins delivery_details -- recipient/courier details stay invisible until the driver actually accepts and orders.driver_id is set, same as get_my_dispatch_offer(). The original function is untouched and keeps working for any caller still on it.';

-- Authenticated drivers only (requirement 8) -- same grant shape as the
-- original get_my_dispatch_offer(): no PUBLIC/anon access, no admin-only
-- restriction either (any authenticated driver may read their own offer).
REVOKE ALL ON FUNCTION public.get_my_dispatch_offer_v2() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_dispatch_offer_v2() TO authenticated;
