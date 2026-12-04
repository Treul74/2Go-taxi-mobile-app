import {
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

// Chat screen polls the active thread on this interval instead of a realtime
// channel -- realtime channel auth doesn't work under this SDK's server mode
// (see services/orders.ts / services/driverOrders.ts for the same constraint).
const CHAT_POLL_MS = 5000;
let pollInterval: ReturnType<typeof setInterval> | null = null;
let pollAppStateSub: NativeEventSubscription | null = null;
let isPollingMessages = false;
let isLoadingConversationsNow = false;

interface MessagingState {
  conversations: Conversation[];
  messages: Record<string, Message[]>;
  /** Whether older messages exist beyond what's loaded, per order. */
  hasMoreMessages: Record<string, boolean>;
  isLoadingConversations: boolean;

  loadConversations: () => Promise<void>;
  loadMessages: (orderId: string) => Promise<void>;
  loadOlderMessages: (orderId: string) => Promise<void>;
  sendMessage: (orderId: string, text: string) => Promise<void>;
  markAsRead: (orderId: string) => Promise<void>;
  getMessages: (orderId: string) => Message[];
  startPolling: (orderId: string) => void;
  stopPolling: () => void;
}

export const useMessagingStore = create<MessagingState>((set, get) => ({
  conversations: [],
  messages: {},
  hasMoreMessages: {},
  isLoadingConversations: false,

  // One conversation per order the current account is matched on (driver
  // assigned), newest first, with a real unread count per thread.
  loadConversations: async () => {
    const { role, customerAccount, driverAccount } = useUserStore.getState();
    const account = role === 'driver' ? driverAccount : customerAccount;
    if (!account) {
      set({ conversations: [] });
      return;
    }

    // The badge poll can overlap a slow request — never run two at once.
    if (isLoadingConversationsNow) return;
    isLoadingConversationsNow = true;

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

      set({ conversations });
    } finally {
      isLoadingConversationsNow = false;
      set({ isLoadingConversations: false });
    }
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
  },
}));
