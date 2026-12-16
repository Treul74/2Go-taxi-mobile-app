-- Realtime offer hints for drivers. PREPARED, NOT APPLIED -- review first.
--
-- Why: drivers learn about a new dispatch offer only by polling
-- get_my_dispatch_offer_v3 every 4 s, so an offer (which lives 20 s) reaches
-- the driver ~2 s late on average and up to ~4 s + one round trip late --
-- up to a fifth of its lifetime gone before the driver even sees it. A
-- cancelled/closed offer likewise stays on screen until the next poll.
--
-- What: whenever one of a driver's dispatch_offers rows is created or
-- changes status, publish 'offer_changed' to `driver_offer:<driver-id>`.
-- The payload carries ids and the status only -- never pickup, fare or
-- customer details. The app (driverOrders.ts subscribeToOfferHints) treats
-- it as a hint and re-reads the offer through the existing, secured
-- get_my_dispatch_offer_v3 RPC, so no data path changes.
--
-- Safety:
--   * The publish is wrapped so a realtime failure can never roll back or
--     block offer creation, acceptance, decline or timeout (dispatch logic
--     is untouched; this trigger only observes it).
--   * Only the driver the channel belongs to can subscribe (same
--     current_driver_id() helper as every other driver policy).
--   * realtime.channels already has RLS enabled (20261215120000); this adds
--     a sibling SELECT policy for the new pattern only.

INSERT INTO realtime.channels (pattern, description, enabled)
VALUES ('driver_offer:%', 'Dispatch offer created/closed hint per driver (offer_changed: ids + status only)', true)
ON CONFLICT (pattern) DO UPDATE
SET description = EXCLUDED.description,
    enabled = EXCLUDED.enabled;

DROP POLICY IF EXISTS drivers_subscribe_own_offer_hints ON realtime.channels;
CREATE POLICY drivers_subscribe_own_offer_hints
ON realtime.channels FOR SELECT
TO authenticated
USING (
  pattern = 'driver_offer:%'
  AND public.current_driver_id() IS NOT NULL
  AND split_part(realtime.channel_name(), ':', 2) = public.current_driver_id()::text
);

CREATE OR REPLACE FUNCTION public.notify_driver_offer_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  BEGIN
    PERFORM realtime.publish(
      'driver_offer:' || NEW.driver_id::text,
      'offer_changed',
      jsonb_build_object('offer_id', NEW.id, 'order_id', NEW.order_id, 'status', NEW.status)
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'notify_driver_offer_change: publish failed for offer %: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS notify_driver_offer_change ON public.dispatch_offers;
CREATE TRIGGER notify_driver_offer_change
AFTER INSERT OR UPDATE OF status ON public.dispatch_offers
FOR EACH ROW EXECUTE FUNCTION public.notify_driver_offer_change();
