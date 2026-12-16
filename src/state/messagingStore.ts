import {
  fetchMatchedOrderIds,
  fetchMessages,
  fetchOrderConversations,
  fetchUnreadCounts,
  MESSAGE_PAGE_SIZE,
  sendMessage as sendMessageToOrder,
  type SenderType,
} from '@/services/messages';
import { useUserStore } from '@/state/userStore';
import type { Conversation, Message } from '@/types';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, type NativeEventSubscription } from 'react-native';
import { create } from 'zustand';

/**
 * Chat conversations/messages, backed by the `messages` table (one thread
 * per order). Both the conversation list and each thread's history are
 * fetched fresh from InsForge -- there is no local mock data left.
 */

const LAST_VIEWED_PREFIX = '@2go/chat_last_viewed:';
// Never-viewed sentinel: every message on a thread counts as unread until
// the chat screen has been opened at least once.
const EPOCH_ISO = new Date(0).toISOString();

/** Last-viewed timestamps for many threads in one AsyncStorage read. */
async function getLastViewedMap(orderIds: string[]): Promise<Record<string, string>> {
  const entries = await AsyncStorage.multiGet(orderIds.map((id) => `${LAST_VIEWED_PREFIX}${id}`));
  const result: Record<string, string> = {};
  orderIds.forEach((id, i) => {
    result[id] = entries[i]?.[1] ?? EPOCH_ISO;
  });
  return result;
}

async function setLastViewed(orderId: string, iso: string): Promise<void> {
  await AsyncStorage.setItem(`${LAST_VIEWED_PREFIX}${orderId}`, iso);
}

/** The logged-in user's own sender identity for their currently active role. */
function getSender(): { senderType: SenderType; senderId: string } | null {
  const { role, customerAccount, driverAccount } = useUserStore.getState();
  if (role === 'driver') {
    return driverAccount ? { senderType: 'driver', senderId: driverAccount.id } : null;
  }
  return customerAccount ? { senderType: 'customer', senderId: customerAccount.id } : null;
}

// Chat screen polls the active thread on this interval. A targeted realtime
// alternative ('chat:<order_id>' -> 'message_created', order_id + message_id
// only) is designed and prepared in migrations/20261213180000_targeted-chat-
// message-realtime.sql, mirroring the order:<id> channel that already drives
// order-status updates live -- realtime itself works fine under this SDK;
// nothing in messages used it yet because no publish trigger existed on the
// messages table. That migration has not been applied (2go_remake is
// paused), so this poll, scoped to exactly the one open thread via
// startPolling/stopPolling below, remains the only implemented mechanism.
const CHAT_POLL_MS = 5000;
let pollInterval: ReturnType<typeof setInterval> | null = null;
let pollAppStateSub: NativeEventSubscription | null = null;
let isPollingMessages = false;

// The Messages tab re-calls loadConversations() on every useFocusEffect, so
// switching Home <-> Messages (or Orders <-> Messages) repeatedly re-fetched
// and re-joined the full conversation list every time, even when nothing had
// changed. Short TTL + in-flight dedup, the same pattern as rideStore's
// rideHistoryFetchedAt/vehicleClassesCache: long enough to kill rapid
// tab-switch thrash, short enough that a deliberate revisit after being away
// still feels current. The per-active-order unread badge (refreshUnreadForOrder,
// polled every 15s from the tabs layout) stays the fast path for new-message
// freshness regardless of this TTL.
const CONVERSATIONS_CACHE_MS = 20 * 1000;
let conversationsFetchedAt = 0;
let conversationsInFlight: Promise<void> | null = null;

// App-open/foreground-resume badge path: order ids + unread counts only, no
// participant join and no last-message lookback (see fetchMatchedOrderIds).
// Kept on its own cache/in-flight pair so it never blocks, or is blocked by,
// the full list's own cache above -- the Messages screen must always be free
// to do its own full fetch the first time it opens, even moments after this
// ran, because placeholder entries would otherwise leak into the list it
// renders directly. unreadByOrder is the single source of truth for the tab
// badge; loadConversations keeps it in sync with the full fetch, and
// refreshUnreadForOrder/markAsRead keep it in sync the rest of the time.
const UNREAD_SUMMARY_CACHE_MS = 20 * 1000;
let unreadSummaryFetchedAt = 0;
let unreadSummaryInFlight: Promise<void> | null = null;

interface MessagingState {
  conversations: Conversation[];
  messages: Record<string, Message[]>;
  /** Whether older messages exist beyond what's loaded, per order. */
  hasMoreMessages: Record<string, boolean>;
  isLoadingConversations: boolean;
  /** Order whose chat screen is open (and polled every 5s), or null. */
  openThreadId: string | null;
  /** Unread count per matched order -- the tab badge's source, kept current by loadUnreadSummary, loadConversations, refreshUnreadForOrder and markAsRead alike. */
  unreadByOrder: Record<string, number>;

  /** `force` bypasses the cache (still shares an in-flight request) -- use when a conversation is known to be missing, never for a routine focus/resume. */
  loadConversations: (options?: { force?: boolean }) => Promise<void>;
  /** Lightweight unread-count-only refresh for app open/foreground resume -- never fetches participant details, last messages, or conversation history. Safe to call far more often than loadConversations. */
  loadUnreadSummary: () => Promise<void>;
  /** Unread count for one order's thread only (one small query); loads the full list if the thread isn't in it yet. */
  refreshUnreadForOrder: (orderId: string) => Promise<void>;
  loadMessages: (orderId: string) => Promise<void>;
  loadOlderMessages: (orderId: string) => Promise<void>;
  sendMessage: (orderId: string, text: string) => Promise<void>;
  markAsRead: (orderId: string) => Promise<void>;
  getMessages: (orderId: string) => Message[];
  startPolling: (orderId: string) => void;
  stopPolling: () => void;
  /** Clears all conversation/message state and the conversations cache. Call on sign-out so a different account signing in on the same device is never shown a stale cached list. */
  resetMessaging: () => void;
}

export const useMessagingStore = create<MessagingState>((set, get) => ({
  conversations: [],
  messages: {},
  hasMoreMessages: {},
  isLoadingConversations: false,
  openThreadId: null,
  unreadByOrder: {},

  // One conversation per order the current account is matched on (driver
  // assigned), newest first, with a real unread count per thread. Cached for
  // CONVERSATIONS_CACHE_MS and deduplicated in-flight (see the constants
  // above) -- the Messages tab's useFocusEffect and the tabs layout's
  // once+resume load both call this far more often than the list can
  // actually change.
  loadConversations: async (options) => {
    const force = options?.force ?? false;
    const { role, customerAccount, driverAccount } = useUserStore.getState();
    const account = role === 'driver' ? driverAccount : customerAccount;
    if (!account) {
      set({ conversations: [] });
      return;
    }

    if (!force && conversationsFetchedAt && Date.now() - conversationsFetchedAt < CONVERSATIONS_CACHE_MS) {
      return;
    }

    if (conversationsInFlight) return conversationsInFlight;

    const request = (async () => {
      set({ isLoadingConversations: true });
      try {
        const orderConversations = await fetchOrderConversations(
          role === 'driver' ? 'driver' : 'passenger',
          account.id
        );

        // One storage read + one unread query for the whole list (was one
        // storage read and one count query per conversation).
        const sender = getSender();
        const orderIds = orderConversations.map((c) => c.orderId);
        const unreadByOrder = sender
          ? await fetchUnreadCounts(sender.senderType, await getLastViewedMap(orderIds))
          : {};

        const conversations = orderConversations.map(
          (c): Conversation => ({
            id: c.orderId,
            participantName: c.participantName,
            participantAvatar: c.participantAvatar,
            lastMessage: c.lastMessage,
            lastMessageTime: c.lastMessageTime,
            unreadCount: unreadByOrder[c.orderId] ?? 0,
            isOnline: c.isOnline,
            rideId: c.orderId,
          })
        );

        set({ conversations, unreadByOrder: Object.fromEntries(conversations.map((c) => [c.id, c.unreadCount])) });
        conversationsFetchedAt = Date.now();
        // A full fetch supersedes any pending lightweight summary's staleness window too.
        unreadSummaryFetchedAt = Date.now();
      } finally {
        set({ isLoadingConversations: false });
      }
    })().finally(() => {
      conversationsInFlight = null;
    });

    conversationsInFlight = request;
    return request;
  },

  // App-open/foreground-resume badge: just the matched order ids and their
  // unread counts, never the participant join or last-message lookback that
  // loadConversations does. Never writes into `conversations` itself -- the
  // Messages screen renders that array directly, so a half-populated
  // (nameless, historyless) placeholder entry would flash real-looking rows.
  loadUnreadSummary: async () => {
    const { role, customerAccount, driverAccount } = useUserStore.getState();
    const account = role === 'driver' ? driverAccount : customerAccount;
    if (!account) return;

    // A full fetch already reflects current unread counts; no need to also run the summary.
    if (conversationsFetchedAt && Date.now() - conversationsFetchedAt < CONVERSATIONS_CACHE_MS) return;
    if (unreadSummaryFetchedAt && Date.now() - unreadSummaryFetchedAt < UNREAD_SUMMARY_CACHE_MS) return;
    if (unreadSummaryInFlight) return unreadSummaryInFlight;

    const request = (async () => {
      const orderIds = await fetchMatchedOrderIds(role === 'driver' ? 'driver' : 'passenger', account.id);
      const sender = getSender();
      const unreadByOrder =
        sender && orderIds.length > 0
          ? await fetchUnreadCounts(sender.senderType, await getLastViewedMap(orderIds))
          : {};

      set({ unreadByOrder });
      unreadSummaryFetchedAt = Date.now();
    })().finally(() => {
      unreadSummaryInFlight = null;
    });

    unreadSummaryInFlight = request;
    return request;
  },

  // Badge refresh during an active ride: only the active order can receive
  // new driver messages, so only its unread count is re-read.
  refreshUnreadForOrder: async (orderId) => {
    if (!get().conversations.some((c) => c.id === orderId)) {
      // The list is known to be missing this order (e.g. a ride was just
      // matched) -- genuinely required, must bypass the cache above.
      await get().loadConversations({ force: true });
      return;
    }

    const sender = getSender();
    if (!sender) return;
    const counts = await fetchUnreadCounts(sender.senderType, await getLastViewedMap([orderId]));
    const unreadCount = counts[orderId] ?? 0;
    set((state) => ({
      conversations: state.conversations.map((conv) =>
        conv.id === orderId && conv.unreadCount !== unreadCount ? { ...conv, unreadCount } : conv
      ),
      unreadByOrder: { ...state.unreadByOrder, [orderId]: unreadCount },
    }));
  },

  // Newest page of one order's thread -- used both for the initial load when
  // the chat screen opens and for each poll tick while it's open. Older pages
  // already loaded (see loadOlderMessages) are kept; only the newest page is
  // refreshed, so a poll never re-downloads or drops history.
  loadMessages: async (orderId) => {
    const latest = await fetchMessages(orderId);
    set((state) => {
      const existing = state.messages[orderId] ?? [];
      const cutoff = latest[0]?.timestamp.getTime();
      const older =
        cutoff === undefined ? existing : existing.filter((m) => m.timestamp.getTime() < cutoff);

      return {
        messages: { ...state.messages, [orderId]: [...older, ...latest] },
        hasMoreMessages:
          orderId in state.hasMoreMessages
            ? state.hasMoreMessages
            : { ...state.hasMoreMessages, [orderId]: latest.length >= MESSAGE_PAGE_SIZE },
      };
    });
  },

  // Prepends the page of messages older than the oldest one loaded.
  loadOlderMessages: async (orderId) => {
    const existing = get().messages[orderId] ?? [];
    if (existing.length === 0 || get().hasMoreMessages[orderId] === false) return;

    const page = await fetchMessages(orderId, { beforeIso: existing[0].timestamp.toISOString() });
    set((state) => {
      const current = state.messages[orderId] ?? [];
      const knownIds = new Set(current.map((m) => m.id));
      return {
        messages: {
          ...state.messages,
          [orderId]: [...page.filter((m) => !knownIds.has(m.id)), ...current],
        },
        hasMoreMessages: { ...state.hasMoreMessages, [orderId]: page.length >= MESSAGE_PAGE_SIZE },
      };
    });
  },

  sendMessage: async (orderId, text) => {
    const sender = getSender();
    if (!sender) {
      console.error('Failed to send message: no active account for the current role.');
      return;
    }

    const { message, errorMessage } = await sendMessageToOrder(
      orderId,
      sender.senderType,
      sender.senderId,
      text
    );

    if (errorMessage || !message) {
      console.error('Failed to send message:', errorMessage);
      return;
    }

    set((state) => ({
      messages: {
        ...state.messages,
        [orderId]: [...(state.messages[orderId] || []), message],
      },
      conversations: state.conversations.map((conv) =>
        conv.id === orderId
          ? { ...conv, lastMessage: message.text, lastMessageTime: message.timestamp }
          : conv
      ),
    }));
  },

  // Persists "seen up to now" for this thread (survives app restart) and
  // clears its badge locally.
  markAsRead: async (orderId) => {
    await setLastViewed(orderId, new Date().toISOString());
    set((state) => ({
      conversations: state.conversations.map((conv) =>
        conv.id === orderId ? { ...conv, unreadCount: 0 } : conv
      ),
      unreadByOrder: { ...state.unreadByOrder, [orderId]: 0 },
    }));
  },

  getMessages: (orderId) => get().messages[orderId] || [],

  // Polls the open thread only while the app is in the foreground: the
  // interval is dropped on background and restarted (with an immediate
  // refresh) on return, and never overlaps a slow request.
  startPolling: (orderId) => {
    get().stopPolling();

    const poll = async () => {
      if (isPollingMessages) return;
      isPollingMessages = true;
      try {
        await get().loadMessages(orderId);
      } finally {
        isPollingMessages = false;
      }
    };
    const begin = () => {
      pollInterval = setInterval(poll, CHAT_POLL_MS);
    };

    begin();
    set({ openThreadId: orderId });
    pollAppStateSub = AppState.addEventListener('change', (next) => {
      if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
      if (next === 'active') {
        void poll();
        begin();
      }
    });
  },

  stopPolling: () => {
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    pollAppStateSub?.remove();
    pollAppStateSub = null;
    if (get().openThreadId !== null) set({ openThreadId: null });
  },

  resetMessaging: () => {
    get().stopPolling();
    conversationsFetchedAt = 0;
    conversationsInFlight = null;
    unreadSummaryFetchedAt = 0;
    unreadSummaryInFlight = null;
    set({
      conversations: [],
      messages: {},
      hasMoreMessages: {},
      isLoadingConversations: false,
      openThreadId: null,
      unreadByOrder: {},
    });
  },
}));
