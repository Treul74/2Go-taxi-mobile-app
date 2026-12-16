-- Restore the per-order realtime channel on 2Go_taxi.
--
-- Root cause of "Not authorized to subscribe to this channel": the customer
-- app subscribes to `order:<order-id>` (src/features/customer/services/
-- orders.ts) and order_realtime_trigger / public.notify_order_update()
-- already publishes 'order_updated' to exactly that name, but
-- realtime.channels on this project holds no rows at all. InsForge only
-- allows a subscribe whose channel name matches an enabled pattern, so every
-- order subscription is rejected (REALTIME_UNAUTHORIZED).
--
-- This migration:
--   1. Registers the 'order:%' pattern.
--   2. Enables RLS on realtime.channels (currently off) so the pattern is
--      not open to every signed-in account.
--   3. Allows SELECT (= subscribe) only to the order's own customer or its
--      currently assigned driver, via the existing SECURITY DEFINER helpers
--      public.current_customer_id() / public.current_driver_id().
--
-- No other pattern exists on this project today, so enabling RLS cannot
-- break any other channel. Publishing is unaffected: realtime.publish() is
-- SECURITY DEFINER and called only from the trigger.

INSERT INTO realtime.channels (pattern, description, enabled)
VALUES ('order:%', 'Per-order status and driver telemetry updates (order_updated)', true)
ON CONFLICT (pattern) DO UPDATE
SET description = EXCLUDED.description,
    enabled = EXCLUDED.enabled;

ALTER TABLE realtime.channels ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customers_and_drivers_subscribe_own_order ON realtime.channels;
CREATE POLICY customers_and_drivers_subscribe_own_order
ON realtime.channels FOR SELECT
TO authenticated
USING (
  pattern = 'order:%'
  AND EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.id = NULLIF(split_part(realtime.channel_name(), ':', 2), '')::uuid
      AND (o.customer_id = public.current_customer_id()
           OR o.driver_id = public.current_driver_id())
  )
);
