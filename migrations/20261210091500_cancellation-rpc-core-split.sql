-- Phase 1C follow-up: split the two cancellation RPCs into
--   * a server-only core that takes the acting driver / customer id, and
--   * the public RPC, which only resolves the caller from the JWT and calls it.
-- Behaviour is identical. The split lets the core be exercised server-side
-- (the SQL tooling cannot impersonate a signed-in user) and keeps the identity
-- resolution in one obvious line. Clients still cannot pass an id: the cores
-- are not executable by anon / authenticated.

-- ---------------------------------------------------------------------------
-- Driver
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.driver_cancel_order_core(
  p_driver_id uuid, p_order_id uuid, p_reason text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
BEGIN
  IF p_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  IF p_reason IS NULL OR NOT (p_reason = ANY (public.driver_cancellation_reasons())) THEN
    RETURN 'INVALID_REASON';
  END IF;

  -- Lock the order first (same lock order as dispatch, accept and decline).
  SELECT id, status, driver_id, driver_arrived_at, reassignment_count
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  -- A retry after a lost response: report success without doing it twice.
  IF EXISTS (
    SELECT 1 FROM public.order_driver_cancellations
    WHERE order_id = p_order_id AND driver_id = p_driver_id
  ) THEN
    RETURN 'ALREADY_CANCELLED';
  END IF;

  IF v_order.driver_id IS DISTINCT FROM p_driver_id THEN
    RETURN 'NOT_YOUR_ORDER';
  END IF;

  CASE v_order.status
    WHEN 'accepted' THEN NULL;
    WHEN 'in_progress' THEN RETURN 'TRIP_IN_PROGRESS';
    WHEN 'completed' THEN RETURN 'ORDER_COMPLETED';
    WHEN 'cancelled' THEN RETURN 'ORDER_CANCELLED';
    ELSE RETURN 'ORDER_CLOSED';
  END CASE;

  INSERT INTO public.order_driver_cancellations (
    order_id, driver_id, reason, reassignment_no, driver_arrived_at
  ) VALUES (
    p_order_id, p_driver_id, p_reason, v_order.reassignment_count + 1, v_order.driver_arrived_at
  );

  -- The driver's own (accepted) offer becomes 'cancelled'. The row stays, so
  -- the unique (order_id, driver_id) keeps them out of this order for good.
  UPDATE public.dispatch_offers
  SET status = 'cancelled', responded_at = now(), reason = 'driver_cancelled'
  WHERE order_id = p_order_id AND driver_id = p_driver_id;

  -- Defensive: no other offer should be open while the order was accepted.
  UPDATE public.dispatch_offers
  SET status = 'cancelled', responded_at = now(), reason = 'order_reassigned'
  WHERE order_id = p_order_id AND status = 'offered';

  -- Back to dispatch. Customer, route, vehicle, payment method and quoted
  -- fare are untouched; the previous driver's trip state is cleared.
  UPDATE public.orders
  SET status = 'pending',
      driver_id = NULL,
      accepted_at = NULL,
      driver_arrived_at = NULL,
      driver_current_lat = NULL,
      driver_current_lng = NULL,
      driver_heading = NULL,
      estimated_arrival_minutes = NULL,
      distance_to_pickup_km = NULL,
      cancelled_by = 'driver',
      cancellation_reason = p_reason,
      cancelled_at = now(),
      reassignment_count = reassignment_count + 1,
      expires_at = now() + public.dispatch_search_window()
  WHERE id = p_order_id;

  UPDATE public.drivers
  SET total_cancelled_rides = coalesce(total_cancelled_rides, 0) + 1
  WHERE id = p_driver_id;

  -- Offer to the next driver now. A failure here must not undo the
  -- cancellation: dispatch_sweep retries within seconds.
  BEGIN
    PERFORM public.dispatch_next(p_order_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'driver_cancel_order: re-dispatch of % failed: %', p_order_id, SQLERRM;
  END;

  RETURN 'OK';
END;
$$;

-- Result codes: see driver_cancel_order_core / the Phase 1C migration.
CREATE OR REPLACE FUNCTION public.driver_cancel_order(p_order_id uuid, p_reason text)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.driver_cancel_order_core(public.current_driver_id(), p_order_id, p_reason)
$$;

-- ---------------------------------------------------------------------------
-- Customer
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.customer_cancel_order_core(
  p_customer_id uuid, p_order_id uuid, p_reason text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
BEGIN
  IF p_customer_id IS NULL THEN
    RETURN 'NOT_CUSTOMER';
  END IF;

  IF p_reason IS NOT NULL AND NOT (p_reason = ANY (public.customer_cancellation_reasons())) THEN
    RETURN 'INVALID_REASON';
  END IF;

  SELECT id, status, customer_id, cancelled_by
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND OR v_order.customer_id IS DISTINCT FROM p_customer_id THEN
    RETURN 'NOT_FOUND';
  END IF;

  CASE v_order.status
    WHEN 'pending', 'accepted' THEN NULL;
    WHEN 'cancelled' THEN
      RETURN CASE WHEN v_order.cancelled_by = 'customer' THEN 'ALREADY_CANCELLED' ELSE 'ORDER_CLOSED' END;
    WHEN 'in_progress' THEN RETURN 'TRIP_IN_PROGRESS';
    WHEN 'completed' THEN RETURN 'ORDER_COMPLETED';
    ELSE RETURN 'ORDER_CLOSED';
  END CASE;

  -- close_dispatch_offers_on_order_change closes an open offer (pending).
  UPDATE public.orders
  SET status = 'cancelled',
      cancelled_by = 'customer',
      cancellation_reason = p_reason,
      cancelled_at = now()
  WHERE id = p_order_id;

  RETURN 'OK';
END;
$$;

CREATE OR REPLACE FUNCTION public.customer_cancel_order(p_order_id uuid, p_reason text DEFAULT NULL)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.customer_cancel_order_core(public.current_customer_id(), p_order_id, p_reason)
$$;

-- ---------------------------------------------------------------------------
-- Privileges: cores are server-only; the wrappers are for signed-in users.
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.driver_cancel_order_core(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.customer_cancel_order_core(uuid, uuid, text) FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.driver_cancel_order(uuid, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.customer_cancel_order(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.driver_cancel_order(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.customer_cancel_order(uuid, text) TO authenticated;
