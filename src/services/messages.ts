import { insforge } from '@/lib/insforge';
import type { Message } from '@/types';

/**
 * Order-thread chat against InsForge.
 *
 * One thread per order (messages.order_id). Read/send is polled by the chat
 * screen on a 5s interval (see messagingStore's startPolling). A targeted
 * realtime alternative is designed and prepared but not yet deployed -- see
 * migrations/20261213180000_targeted-chat-message-realtime.sql.
 */

export type SenderType = 'customer' | 'driver';

interface MessageRow {
  id: string;
  order_id: string;
  sender_type: SenderType;
  sender_id: string;
  message_text: string;
  created_at: string;
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.order_id,
    senderId: row.sender_id,
    text: row.message_text,
    timestamp: new Date(row.created_at),
    // Per-message read receipts aren't tracked -- the Messages tab unread
    // badge is derived from a last-viewed timestamp instead (see
    // fetchUnreadCount below), not this flag.
    isRead: true,
  };
}

/** How many messages one chat page loads (the newest page on open/poll, then older pages on demand). */
export const MESSAGE_PAGE_SIZE = 50;

/**
 * One page of an order's chat thread, oldest first within the page. With no
 * `beforeIso` this is the newest page; with it, the page of messages strictly
 * older than that timestamp (for "load earlier").
 */
export async function fetchMessages(
  orderId: string,
  options: { limit?: number; beforeIso?: string } = {}
): Promise<Message[]> {
  const { limit = MESSAGE_PAGE_SIZE, beforeIso } = options;

  let query = insforge.database
    .from('messages')
    .select('id, order_id, sender_type, sender_id, message_text, created_at')
    .eq('order_id', orderId);
  if (beforeIso) query = query.lt('created_at', beforeIso);

  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(limit)
    .returns<MessageRow[]>();

  if (error || !data) return [];
  return data.map(toMessage).reverse();
}

/** Sends a chat message on the given order's thread. */
export async function sendMessage(
  orderId: string,
  senderType: SenderType,
  senderId: string,
  text: string
): Promise<{ message: Message | null; errorMessage: string | null }> {
  const { data, error } = await insforge.database
    .from('messages')
    .insert([
      {
        order_id: orderId,
        sender_type: senderType,
        sender_id: senderId,
        message_text: text,
      },
    ])
    .select('id, order_id, sender_type, sender_id, message_text, created_at')
    .single<MessageRow>();

  if (error || !data) {
    return { message: null, errorMessage: error?.message ?? 'Could not send message.' };
  }
  return { message: toMessage(data), errorMessage: null };
}

/** Safety cap on how many unread rows the badge query will read in one go. */
const UNREAD_QUERY_LIMIT = 1000;

/**
 * Unread counts for many threads in ONE round trip (replaces one count query
 * per conversation). `sinceByOrder` maps each order id to its last-viewed ISO
 * timestamp; a message counts as unread when it is from the other party and
 * newer than that thread's own timestamp. Only two columns are read, narrowed
 * server-side by the oldest timestamp, then tallied per order here.
 */
export async function fetchUnreadCounts(
  myRole: SenderType,
  sinceByOrder: Record<string, string>
): Promise<Record<string, number>> {
  const orderIds = Object.keys(sinceByOrder);
  const counts: Record<string, number> = {};
  for (const id of orderIds) counts[id] = 0;
  if (orderIds.length === 0) return counts;

  const otherRole: SenderType = myRole === 'customer' ? 'driver' : 'customer';
  const oldestSince = orderIds.reduce(
    (min, id) => (sinceByOrder[id] < min ? sinceByOrder[id] : min),
    sinceByOrder[orderIds[0]]
  );

  const { data, error } = await insforge.database
    .from('messages')
    .select('order_id, created_at')
    .in('order_id', orderIds)
    .eq('sender_type', otherRole)
    .gt('created_at', oldestSince)
    .limit(UNREAD_QUERY_LIMIT)
    .returns<{ order_id: string; created_at: string }[]>();

  if (error || !data) return counts;
  for (const row of data) {
    if (row.created_at > sinceByOrder[row.order_id]) counts[row.order_id] += 1;
  }
  return counts;
}

interface ConversationOrderRow {
  id: string;
  created_at: string;
  updated_at: string | null;
  drivers?: {
    id: string;
    first_name: string;
    last_name: string;
    profile_photo_url: string | null;
    driver_status: string | null;
  } | null;
  customers?: {
    id: string;
    first_name: string;
    last_name: string;
    profile_photo_url: string | null;
  } | null;
}

export interface OrderConversation {
  orderId: string;
  participantName: string;
  participantAvatar?: string;
  isOnline: boolean;
  lastMessage: string;
  lastMessageTime: Date;
}

/** Newest-messages window read per conversation when finding each thread's last message. */
const LAST_MESSAGE_LOOKBACK_PER_ORDER = 20;

interface LastMessageRow {
  order_id: string;
  sender_type: SenderType;
  message_text: string;
  created_at: string;
}

interface MatchedOrderIdRow {
  id: string;
}

/**
 * Just the matched-order ids for this account (no join, no last-message
 * lookback) -- the lightweight half of fetchOrderConversations below, used
 * for an app-open/foreground-resume unread badge that must not pull
 * participant details or message history just to produce a count.
 */
export async function fetchMatchedOrderIds(
  role: 'passenger' | 'driver',
  accountId: string
): Promise<string[]> {
  const query =
    role === 'passenger'
      ? insforge.database.from('orders').select('id').eq('customer_id', accountId).not('driver_id', 'is', null)
      : insforge.database.from('orders').select('id').eq('driver_id', accountId);

  const { data, error } = await query
    .order('updated_at', { ascending: false })
    .limit(30)
    .returns<MatchedOrderIdRow[]>();

  if (error || !data) return [];
  return data.map((row) => row.id);
}

/**
 * One conversation per matched order (driver assigned), for the Messages
 * tab list. Newest order first. Two queries: the matched orders themselves,
 * then every message on those orders in one shot (grouped client-side) to
 * avoid an N+1 "latest message per order" round trip.
 */
export async function fetchOrderConversations(
  role: 'passenger' | 'driver',
  accountId: string
): Promise<OrderConversation[]> {
  const query =
    role === 'passenger'
      ? insforge.database
          .from('orders')
          .select(
            'id, created_at, updated_at, drivers(id, first_name, last_name, profile_photo_url, driver_status)'
          )
          .eq('customer_id', accountId)
          .not('driver_id', 'is', null)
      : insforge.database
          .from('orders')
          .select('id, created_at, updated_at, customers(id, first_name, last_name, profile_photo_url)')
          .eq('driver_id', accountId);

  const { data: orders, error } = await query
    .order('updated_at', { ascending: false })
    .limit(30)
    .returns<ConversationOrderRow[]>();

  if (error || !orders || orders.length === 0) return [];

  const orderIds = orders.map((o) => o.id);
  // Bounded: only the newest messages across these orders are needed to find
  // each thread's last one, not their entire history.
  const { data: messageRows } = await insforge.database
    .from('messages')
    .select('order_id, sender_type, message_text, created_at')
    .in('order_id', orderIds)
    .order('created_at', { ascending: false })
    .limit(orderIds.length * LAST_MESSAGE_LOOKBACK_PER_ORDER)
    .returns<LastMessageRow[]>();

  const lastMessageByOrder = new Map<string, LastMessageRow>();
  for (const row of messageRows ?? []) {
    if (!lastMessageByOrder.has(row.order_id)) {
      lastMessageByOrder.set(row.order_id, row);
    }
  }

  return orders
    .map((order): OrderConversation | null => {
      const other = role === 'passenger' ? order.drivers : order.customers;
      if (!other) return null;

      const last = lastMessageByOrder.get(order.id);

      return {
        orderId: order.id,
        participantName: `${other.first_name} ${other.last_name}`.trim(),
        participantAvatar: other.profile_photo_url ?? undefined,
        isOnline: role === 'passenger' ? order.drivers?.driver_status === 'online' : false,
        lastMessage: last?.message_text ?? 'Start the conversation',
        lastMessageTime: new Date(last?.created_at ?? order.updated_at ?? order.created_at),
      };
    })
    .filter((c): c is OrderConversation => c !== null);
}
