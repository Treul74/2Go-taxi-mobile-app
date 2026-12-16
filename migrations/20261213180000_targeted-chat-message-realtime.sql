-- Targeted realtime event for new chat messages (Audit 66, Part 2).
--
-- PREPARED, NOT YET APPLIED -- 2go_remake is paused (usage_limit_exceeded) as
-- of this writing, so this migration could not be deployed or verified live.
-- Do not wire any client-side realtime.subscribe('chat:...') call until this
-- has actually been applied and verified against the live project: a
-- subscription with no matching channel/trigger on the server is dead code
-- that looks like realtime support but delivers nothing. Until then the
-- existing 5s active-chat-only poll (messagingStore's startPolling/
-- stopPolling, scoped to exactly the one open thread) remains the sole,
-- fully working mechanism and must not be removed or weakened.
--
-- What this adds:
--   * A 'chat:%' realtime channel pattern, one channel per order
--     ('chat:<order_id>'), mirroring the existing 'order:%' pattern's naming.
--   * An AFTER INSERT trigger on public.messages that publishes a TARGETED
--     event -- order_id + the new message's id only, never the message text
--     or sender id -- so a listener knows to re-fetch, not what was said.
--     The chat screen already re-fetches the newest page on every poll tick
--     (loadMessages -> fetchMessages); a realtime listener would call the
--     exact same function, just event-driven instead of time-driven. This
--     keeps message delivery, ordering and read receipts completely
--     unchanged -- only the trigger for a refetch would change.
--   * RLS on realtime.channels restricting subscription to the channel's
--     own two parties (the order's customer or its assigned driver), using
--     the same current_customer_id()/current_driver_id() + EXISTS pattern as
--     the existing customers_select_own_order_messages /
--     drivers_select_own_order_messages policies on public.messages itself
--     (see backend/db/baseline/20261209_2go-remake-public-schema.sql).
--
-- CORRECTED DURING VERIFICATION (Audit 66 follow-up): this migration was
-- originally written to flag the already-live 'order:%' channel's missing
-- RLS as a separate, unfixed finding and leave it alone. That was wrong to
-- leave alone in THIS migration specifically: realtime.channels has no
-- existing policy at all today, which only works because RLS is not yet
-- enabled on it -- with RLS off, every row is readable regardless of policy
-- content. The moment this migration's own `ALTER TABLE ... ENABLE ROW LEVEL
-- SECURITY` runs, Postgres starts denying every row that no permissive
-- policy covers. Adding only a 'chat:%' policy and enabling RLS would, as a
-- side effect of this migration, have silently broken the live 'order:%'
-- channel that order-status tracking already depends on today. So this
-- migration now also adds the 'order:%' policy that should already have
-- existed, using the same ownership check -- enabling RLS and covering both
-- existing channel patterns happen together, atomically, in one migration.
INSERT INTO realtime.channels (pattern, description, enabled)
VALUES ('chat:%', 'New-message notification per order chat thread (order_id + message_id only, no message body)', true)
ON CONFLICT (pattern) DO UPDATE
SET description = EXCLUDED.description,
    enabled = EXCLUDED.enabled;

ALTER TABLE realtime.channels ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customers_and_drivers_subscribe_own_order_chat ON realtime.channels;
CREATE POLICY customers_and_drivers_subscribe_own_order_chat
ON realtime.channels FOR SELECT
TO authenticated
USING (
  pattern = 'chat:%'
  AND EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.id = NULLIF(split_part(realtime.channel_name(), ':', 2), '')::uuid
      AND (o.customer_id = public.current_customer_id() OR o.driver_id = public.current_driver_id())
  )
);

-- Pre-existing 'order:%' channel (order_realtime_trigger / notify_order_
-- update(), see 20261210110000_abandoned-trip-handling.sql) -- previously no
-- RLS at all (any authenticated account that knew or guessed an order id
-- could subscribe to its updates); now scoped the same way as 'chat:%'.
DROP POLICY IF EXISTS customers_and_drivers_subscribe_own_order ON realtime.channels;
CREATE POLICY customers_and_drivers_subscribe_own_order
ON realtime.channels FOR SELECT
TO authenticated
USING (
  pattern = 'order:%'
  AND EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.id = NULLIF(split_part(realtime.channel_name(), ':', 2), '')::uuid
      AND (o.customer_id = public.current_customer_id() OR o.driver_id = public.current_driver_id())
  )
);

CREATE OR REPLACE FUNCTION public.notify_new_chat_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM realtime.publish(
    'chat:' || NEW.order_id::text,
    'message_created',
    jsonb_build_object('order_id', NEW.order_id, 'message_id', NEW.id)
  );
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.notify_new_chat_message() IS
  'Targeted chat realtime event: order_id + message_id only. Never publishes message_text or sender_id -- a listener must re-fetch through the existing RLS-scoped fetchMessages() query, not read the message from the event payload.';

DROP TRIGGER IF EXISTS notify_new_chat_message ON public.messages;
CREATE TRIGGER notify_new_chat_message
AFTER INSERT ON public.messages
FOR EACH ROW EXECUTE FUNCTION public.notify_new_chat_message();
