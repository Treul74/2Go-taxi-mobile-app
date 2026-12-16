-- Phase 1C follow-up: same core / wrapper split for the two driver offer RPCs
-- (accept_dispatch_offer, decline_dispatch_offer), so the full
-- dispatch -> accept -> cancel -> re-dispatch -> accept path can be exercised
-- server-side. Logic is copied unchanged from the latest definitions
-- (20261210090000 for accept, 20261210044646 for decline); the only change
-- is that the driver id is a parameter of the server-only core and the
-- public RPC passes current_driver_id().

CREATE OR REPLACE FUNCTION public.accept_dispatch_offer_core(p_driver_id uuid, p_offer_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order_id uuid;
  v_order record;
  v_offer record;
  v_insufficient_credit boolean := false;
BEGIN
  IF p_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  SELECT order_id INTO v_order_id
  FROM public.dispatch_offers
  WHERE id = p_offer_id AND driver_id = p_driver_id;
  IF NOT FOUND THEN
    RETURN 'NOT_YOUR_OFFER';
  END IF;

  -- Lock order, then offer (same order as dispatch_next).
  SELECT status, driver_id INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT status, expires_at INTO v_offer FROM public.dispatch_offers WHERE id = p_offer_id FOR UPDATE;

  IF v_order.status = 'cancelled' THEN
    RETURN 'ORDER_CANCELLED';
  END IF;
  IF v_order.status <> 'pending' OR v_order.driver_id IS NOT NULL THEN
    RETURN 'ORDER_UNAVAILABLE';
  END IF;

  IF v_offer.status <> 'offered' OR v_offer.expires_at <= now() THEN
    IF v_offer.status = 'offered' THEN
      PERFORM public.dispatch_next(v_order_id);  -- times it out and moves on
    END IF;
    RETURN 'OFFER_EXPIRED';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.drivers d
    WHERE d.id = p_driver_id AND d.account_status = 'approved' AND d.driver_status = 'online'
  ) OR EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.driver_id = p_driver_id AND o.status IN ('accepted', 'in_progress')
  ) THEN
    UPDATE public.dispatch_offers
    SET status = 'cancelled', responded_at = now(), reason = 'driver_not_eligible'
    WHERE id = p_offer_id;
    PERFORM public.dispatch_next(v_order_id);
    RETURN 'NOT_ELIGIBLE';
  END IF;

  BEGIN
    -- handle_order_acceptance (unchanged) still runs here: credit minimum,
    -- active vehicle class, fee stamping. A replacement driver's acceptance
    -- clears the previous driver's cancellation fields (history stays in
    -- order_driver_cancellations).
    UPDATE public.orders
    SET status = 'accepted', driver_id = p_driver_id, accepted_at = now(),
        cancelled_by = NULL, cancellation_reason = NULL, cancelled_at = NULL
    WHERE id = v_order_id;
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'Insufficient service credits%' THEN
      v_insufficient_credit := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF v_insufficient_credit THEN
    UPDATE public.dispatch_offers
    SET status = 'declined', responded_at = now(), reason = 'insufficient_credit'
    WHERE id = p_offer_id;
    PERFORM public.dispatch_next(v_order_id);
    RETURN 'INSUFFICIENT_CREDIT';
  END IF;

  UPDATE public.dispatch_offers
  SET status = 'accepted', responded_at = now(), reason = NULL
  WHERE id = p_offer_id;

  RETURN 'OK';
END;
$$;

CREATE OR REPLACE FUNCTION public.accept_dispatch_offer(p_offer_id uuid)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.accept_dispatch_offer_core(public.current_driver_id(), p_offer_id)
$$;

CREATE OR REPLACE FUNCTION public.decline_dispatch_offer_core(p_driver_id uuid, p_offer_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order_id uuid;
  v_status text;
BEGIN
  IF p_driver_id IS NULL THEN
    RETURN 'NOT_DRIVER';
  END IF;

  SELECT order_id INTO v_order_id
  FROM public.dispatch_offers
  WHERE id = p_offer_id AND driver_id = p_driver_id;
  IF NOT FOUND THEN
    RETURN 'NOT_YOUR_OFFER';
  END IF;

  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT status INTO v_status FROM public.dispatch_offers WHERE id = p_offer_id FOR UPDATE;

  IF v_status <> 'offered' THEN
    RETURN 'OFFER_EXPIRED';
  END IF;

  UPDATE public.dispatch_offers
  SET status = 'declined', responded_at = now(), reason = 'declined'
  WHERE id = p_offer_id;

  PERFORM public.dispatch_next(v_order_id);
  RETURN 'OK';
END;
$$;

CREATE OR REPLACE FUNCTION public.decline_dispatch_offer(p_offer_id uuid)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.decline_dispatch_offer_core(public.current_driver_id(), p_offer_id)
$$;

REVOKE EXECUTE ON FUNCTION public.accept_dispatch_offer_core(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.decline_dispatch_offer_core(uuid, uuid) FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.accept_dispatch_offer(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.decline_dispatch_offer(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_dispatch_offer(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decline_dispatch_offer(uuid) TO authenticated;
