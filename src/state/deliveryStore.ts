import {
  fetchDeliveryOrderDetail,
  fetchDeliveryOrderHistory,
  DELIVERY_HISTORY_PAGE_SIZE,
} from '@/features/customer/services/deliveryOrders';
import { fetchActiveCustomerOrder, fetchCustomerOrderById, type OrderStatus } from '@/features/customer/services/orders';
import { createBackoffRetry } from '@/lib/backoffRetry';
import { generateUuidV4 } from '@/lib/uuid';
import type { BookingRecoveryState } from '@/state/rideStore';
import {
  customerRecoveryScope,
  isTerminalBackendStatus,
  noteRecoveryWrite,
  toRecoveryStatus,
  tripRecovery,
} from '@/services/tripRecovery';
import type { RideHistoryItem } from '@/features/customer/types';
import type { PaymentMethod, VehicleType } from '@/types';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export interface DeliveryRecipient {
  name: string;
  phone: string;
}

/**
 * Minimal, locally-persisted pointer to the customer's open delivery order —
 * just enough to show a "you have an active delivery" banner and let the
 * passenger manually open Track Delivery, never enough (and never used) to
 * render it as if it were live data. Set once at order-creation time
 * (RecipientDetailsScreen) and only ever updated or cleared by an explicit
 * Track Delivery fetch's result (see DeliveryTrackScreen's
 * syncActiveDeliveryStatus call) or by a history fetch that already
 * includes the same order (clearActiveDeliveryIfMatches) — restoring it on
 * app start is a plain AsyncStorage read, never a network request (see
 * audit_reports/75_passenger-delivery-history-restoration_14-12.md).
 */
export interface ActiveDeliveryRef {
  orderId: string;
  orderNumber: number;
  fareAmount: number;
  status: OrderStatus;
  /** When this pointer was last written — lets the UI show "as of HH:MM" instead of implying it's live. */
  savedAt: string;
}

// Express delivery speed tier and courier-provider choice made on the
// Express order form. Kept here (not local useState) so the selection
// survives the push to the Enter Details screen -- see
// ExpressOrderScreen/RecipientDetailsScreen.
export type DeliveryScheduleKey = 'asap' | '30min' | '2hr';
export type DeliveryCourierKey = 'any' | 'bike' | 'car';

interface DeliveryState {
  // Which delivery service the passenger picked on the "Send a package"
  // screen. Isolated from rideStore.selectedVehicle (Taxi's field) so
  // switching between Taxi and Delivery never changes, or is changed by,
  // the other service's selection -- see audit_reports/50 and 51.
  selectedOption: VehicleType;
  paymentMethod: PaymentMethod;

  schedule: DeliveryScheduleKey;
  courierOption: DeliveryCourierKey;

  // Recipient details + courier note from the recipient-details step.
  // Isolated from rideStore.bookingFor/driverInstructions -- those belong to
  // Taxi's "Book for someone else" / "Instructions for driver" features and
  // must never be populated by a Delivery order.
  recipient: DeliveryRecipient | null;
  courierNote: string;

  // Independent per-location comments entered on the Enter Details screen
  // (e.g. "leave at the gate" for pickup vs "call on arrival" for drop-off).
  pickupComment: string;
  dropoffComment: string;

  // Locally-persisted active-delivery pointer (see ActiveDeliveryRef) — the
  // only field this store persists to AsyncStorage (partialize below).
  activeDelivery: ActiveDeliveryRef | null;

  /** Startup recovery of a recorded delivery: verifying / reconnecting (record kept, retried) / idle. Not persisted. */
  deliveryRecoveryState: BookingRecoveryState;
  /** Set once recovery verified an open delivery: the home screen opens Track Delivery for it and clears this. Not persisted. */
  recoveredDeliveryOrderId: string | null;

  // Completed/cancelled delivery history, for the Activity screen — mirrors
  // rideStore's own rideHistory/pagination/cache-TTL shape exactly, kept
  // here (not in rideStore) since it's Delivery's own domain. Never
  // persisted: always re-fetched, never trusted as still-current once stale.
  deliveryHistory: RideHistoryItem[];
  isLoadingDeliveryHistory: boolean;
  isLoadingMoreDeliveryHistory: boolean;
  deliveryHistoryHasMore: boolean;

  setSelectedOption: (option: VehicleType) => void;
  setPaymentMethod: (method: PaymentMethod) => void;
  setSchedule: (schedule: DeliveryScheduleKey) => void;
  setCourierOption: (courier: DeliveryCourierKey) => void;
  setRecipient: (recipient: DeliveryRecipient | null) => void;
  setCourierNote: (note: string) => void;
  setPickupComment: (note: string) => void;
  setDropoffComment: (note: string) => void;
  reset: () => void;

  setActiveDelivery: (ref: ActiveDeliveryRef | null) => void;
  /** Clears the active-delivery pointer only if it still points at this order — called once an explicit fetch (Track Delivery, or a history fetch that already includes it) confirms the order reached a terminal status. */
  clearActiveDeliveryIfMatches: (orderId: string) => void;
  /** Reconciles the pointer with a fresher status an explicit fetch (Track Delivery) just returned for this same order — clears it on a terminal status, otherwise just refreshes status/fare/savedAt. Never called from an automatic/background fetch. */
  syncActiveDeliveryStatus: (orderId: string, status: OrderStatus, fareAmount: number) => void;

  fetchDeliveryHistory: (options?: { force?: boolean }) => Promise<void>;
  loadMoreDeliveryHistory: () => Promise<void>;
}

const initialState = {
  selectedOption: 'bike' as VehicleType,
  paymentMethod: 'cash' as PaymentMethod,
  schedule: 'asap' as DeliveryScheduleKey,
  courierOption: 'any' as DeliveryCourierKey,
  recipient: null as DeliveryRecipient | null,
  courierNote: '',
  pickupComment: '',
  dropoffComment: '',
};

// Cache TTL + in-flight de-dup for deliveryHistory, mirroring rideStore's own
// module-level rideHistoryFetchedAt/rideHistoryInFlight reasoning: the
// Activity screen's useFocusEffect calls fetchDeliveryHistory() far more
// often than the underlying data can change, so a plain (non-forced) call
// only reaches the network once the TTL has actually expired.
const DELIVERY_HISTORY_CACHE_MS = 60_000;
let deliveryHistoryFetchedAt = 0;
let deliveryHistoryInFlight: Promise<void> | null = null;

export const useDeliveryStore = create<DeliveryState>()(
  persist(
    (set, get) => ({
      ...initialState,
      activeDelivery: null,
      deliveryRecoveryState: 'idle',
      recoveredDeliveryOrderId: null,
      deliveryHistory: [],
      isLoadingDeliveryHistory: false,
      isLoadingMoreDeliveryHistory: false,
      deliveryHistoryHasMore: false,

      setSelectedOption: (option) => set({ selectedOption: option }),
      setPaymentMethod: (method) => set({ paymentMethod: method }),
      setSchedule: (schedule) => set({ schedule }),
      setCourierOption: (courier) => set({ courierOption: courier }),
      setRecipient: (recipient) => set({ recipient }),
      setCourierNote: (note) => set({ courierNote: note }),
      setPickupComment: (note) => set({ pickupComment: note }),
      setDropoffComment: (note) => set({ dropoffComment: note }),
      reset: () => set({ ...initialState }),

      setActiveDelivery: (ref) => set({ activeDelivery: ref }),
      clearActiveDeliveryIfMatches: (orderId) => {
        if (get().activeDelivery?.orderId === orderId) set({ activeDelivery: null });
      },
      syncActiveDeliveryStatus: (orderId, status, fareAmount) => {
        // A fresh backend read: keep the recovery record in step (cleared on
        // a terminal status), even if the banner pointer moved on.
        recordDeliveryStatus(orderId, status);
        const active = get().activeDelivery;
        if (!active || active.orderId !== orderId) return;
        if (status === 'completed' || status === 'cancelled' || status === 'expired') {
          set({ activeDelivery: null });
        } else {
          set({ activeDelivery: { ...active, status, fareAmount, savedAt: new Date().toISOString() } });
        }
      },

      // Replaces deliveryHistory with the customer's real completed/cancelled
      // delivery orders. Never polled or subscribed — only called from the
      // Activity screen's focus effect (cache-gated) and pull/"load more".
      fetchDeliveryHistory: async (options) => {
        const force = options?.force ?? false;
        if (!force && deliveryHistoryFetchedAt && Date.now() - deliveryHistoryFetchedAt < DELIVERY_HISTORY_CACHE_MS) {
          return;
        }
        if (deliveryHistoryInFlight) return deliveryHistoryInFlight;

        const request = (async () => {
          set({ isLoadingDeliveryHistory: true });
          try {
            const history = await fetchDeliveryOrderHistory();
            set({ deliveryHistory: history, deliveryHistoryHasMore: history.length >= DELIVERY_HISTORY_PAGE_SIZE });
            deliveryHistoryFetchedAt = Date.now();
            // The pointer is only ever cleared by an explicit fetch's result
            // (never assumed) -- this history page already carries that
            // confirmation for free when the active order shows up in it.
            const active = get().activeDelivery;
            if (active && history.some((item) => item.id === active.orderId)) {
              set({ activeDelivery: null });
            }
            // Same confirmation for the recovery record: history only holds
            // completed/cancelled orders.
            void clearFinishedDeliveryRecord(history);
          } finally {
            set({ isLoadingDeliveryHistory: false });
          }
        })();

        deliveryHistoryInFlight = request;
        try {
          await request;
        } finally {
          deliveryHistoryInFlight = null;
        }
      },

      loadMoreDeliveryHistory: async () => {
        const { deliveryHistory, deliveryHistoryHasMore, isLoadingMoreDeliveryHistory, isLoadingDeliveryHistory } = get();
        if (!deliveryHistoryHasMore || isLoadingMoreDeliveryHistory || isLoadingDeliveryHistory) return;

        set({ isLoadingMoreDeliveryHistory: true });
        try {
          const page = await fetchDeliveryOrderHistory({ offset: deliveryHistory.length });
          set((state) => {
            const knownIds = new Set(state.deliveryHistory.map((r) => r.id));
            return {
              deliveryHistory: [...state.deliveryHistory, ...page.filter((r) => !knownIds.has(r.id))],
              deliveryHistoryHasMore: page.length >= DELIVERY_HISTORY_PAGE_SIZE,
            };
          });
        } finally {
          set({ isLoadingMoreDeliveryHistory: false });
        }
      },
    }),
    {
      name: 'delivery-storage',
      storage: createJSONStorage(() => AsyncStorage),
      version: 1,
      // Only the active-delivery pointer survives a restart -- the draft
      // form fields and history are deliberately left out (draft fields
      // were always memory-only; history must always be freshly fetched,
      // never trusted as still-current from a previous session).
      partialize: (state) => ({ activeDelivery: state.activeDelivery }),
    }
  )
);

// ---------------------------------------------------------------------------
// Delivery crash protection (local trip recovery, src/lib/tripRecovery.ts).
// create_delivery_order is idempotent on its key: the key is recorded
// BEFORE the request, so a resubmission after a crash or a lost answer gets
// the original order back from the backend instead of a second one.
// ---------------------------------------------------------------------------

/** Keeps the Delivery record in step with a status the backend just reported. */
function recordDeliveryStatus(orderId: string, status: OrderStatus) {
  const scope = customerRecoveryScope('delivery');
  const recoveryStatus = toRecoveryStatus(status);
  if (!scope || !recoveryStatus) return;
  const write = isTerminalBackendStatus(recoveryStatus)
    ? tripRecovery.clearVerified(scope, { orderId }, recoveryStatus)
    : tripRecovery.update(scope, { orderId }, { backendStatus: recoveryStatus, verified: true });
  void write.then((result) => noteRecoveryWrite(`delivery ${recoveryStatus}`, result));
}

async function clearFinishedDeliveryRecord(history: RideHistoryItem[]) {
  const scope = customerRecoveryScope('delivery');
  if (!scope) return;
  const record = await tripRecovery.get(scope);
  const finished = record?.orderId ? history.find((item) => item.id === record.orderId) : undefined;
  const status = toRecoveryStatus(finished?.status);
  if (record?.orderId && status && isTerminalBackendStatus(status)) {
    noteRecoveryWrite('delivery finished', await tripRecovery.clearVerified(scope, { orderId: record.orderId }, status));
  }
}

/**
 * Returns the key to send with create_delivery_order, recorded before the
 * request goes out: the in-progress attempt's key, else the key of an
 * earlier request whose answer never arrived (so its order, if it was
 * created, comes back instead of a duplicate), else a new one.
 */
export async function beginDeliveryIntent(currentKey: string | null): Promise<string> {
  const scope = customerRecoveryScope('delivery');
  let key = currentKey;
  if (!key && scope) {
    const record = await tripRecovery.get(scope);
    if (record && !record.orderId && record.idempotencyKey) key = record.idempotencyKey;
  }
  key ??= generateUuidV4();
  if (scope) {
    // Replaces only a record for an already-created order (the banner
    // pointer still tracks that one) -- an unanswered intent was reused above.
    noteRecoveryWrite(
      'delivery intent',
      await tripRecovery.save(scope, { orderType: 'delivery', localState: 'creating', idempotencyKey: key }, { replace: true })
    );
  }
  return key;
}

/**
 * Attaches the order the backend returned to the recorded intent. Returns
 * 'finished_earlier' when the key turned out to belong to an earlier request
 * that went through and has since finished -- that order is not this one,
 * so the caller sends a fresh request.
 */
export async function confirmDeliveryCreated(
  key: string,
  order: { id: string; status: OrderStatus }
): Promise<'created' | 'finished_earlier'> {
  const scope = customerRecoveryScope('delivery');
  const status = toRecoveryStatus(order.status);
  if (scope) {
    noteRecoveryWrite(
      'delivery created',
      await tripRecovery.update(
        scope,
        { idempotencyKey: key, orderId: null },
        { orderId: order.id, localState: 'active', backendStatus: status ?? undefined, verified: true }
      )
    );
  }
  if (!isTerminalBackendStatus(status)) return 'created';
  if (scope && status) noteRecoveryWrite('delivery finished', await tripRecovery.clearVerified(scope, { orderId: order.id }, status));
  return 'finished_earlier';
}

let deliveryCheckedFor: string | null = null;
let deliveryCheckInFlight = false;
// Re-checks a recorded delivery the backend couldn't confirm (5 s doubling
// to 60 s), stopping at the first answer.
const deliveryRecoveryRetry = createBackoffRetry(() => {
  const customerId = deliveryCheckedFor;
  deliveryCheckedFor = null;
  if (customerId) void restoreActiveDelivery(customerId);
});

function setDeliveryRecovery(deliveryRecoveryState: BookingRecoveryState) {
  useDeliveryStore.setState({ deliveryRecoveryState });
}

/** Puts the banner pointer back from a verified open order (pointer lost, or recovered from an intent). */
async function restoreDeliveryPointer(orderId: string): Promise<boolean> {
  const detail = await fetchDeliveryOrderDetail(orderId);
  if (!detail) return false;
  useDeliveryStore.getState().setActiveDelivery({
    orderId: detail.id,
    orderNumber: detail.order_number,
    fareAmount: Number(detail.fare_amount) || 0,
    status: detail.status,
    savedAt: new Date().toISOString(),
  });
  return true;
}

/**
 * Startup recovery for Delivery, local first, once per customer per app
 * session. No record: nothing is fetched. A recorded order: ONE read of that
 * order -- finished/gone clears the record and the banner pointer, open
 * refreshes the pointer and asks the home screen to open Track Delivery
 * (recoveredDeliveryOrderId). A request whose answer was lost: one lookup of
 * the customer's open delivery. Unreachable backend: the record is kept,
 * shown as reconnecting and re-checked with backoff.
 */
export async function restoreActiveDelivery(customerId: string): Promise<void> {
  if (deliveryCheckedFor === customerId || deliveryCheckInFlight) return;
  const scope = customerRecoveryScope('delivery');
  if (!scope) return;
  deliveryCheckedFor = customerId;
  const record = await tripRecovery.get(scope);
  if (!record) return;

  deliveryCheckInFlight = true;
  setDeliveryRecovery('verifying');
  let verified = false;
  try {
    if (!record.orderId) {
      if (!record.idempotencyKey) {
        verified = true; // never written without one (parse guards it): nothing to check
        return;
      }
      const { order, errorMessage } = await fetchActiveCustomerOrder(customerId, 'delivery');
      if (errorMessage) return;
      const known = useDeliveryStore.getState().activeDelivery?.orderId;
      if (!order || order.id === known) {
        // No open delivery besides the one already tracked: the request
        // never created an order (or it already finished, and shows in history).
        noteRecoveryWrite('delivery intent dropped', await tripRecovery.discardIntent(scope, { idempotencyKey: record.idempotencyKey, orderId: null }));
        verified = true;
        return;
      }
      const status = toRecoveryStatus(order.status);
      if (!status) return;
      if ((await confirmDeliveryCreated(record.idempotencyKey, { id: order.id, status: order.status })) === 'created') {
        if (!(await restoreDeliveryPointer(order.id))) return;
        useDeliveryStore.setState({ recoveredDeliveryOrderId: order.id });
      }
      verified = true;
      return;
    }

    const orderId = record.orderId;
    const { order, errorMessage } = await fetchCustomerOrderById(orderId, 'delivery');
    if (errorMessage) return;
    const status = order ? toRecoveryStatus(order.status) : null;
    if (order && !status) return;
    if (!order || isTerminalBackendStatus(status)) {
      // Verified finished (or not this customer's): clean up, restore nothing.
      noteRecoveryWrite('delivery finished', await tripRecovery.clearVerified(scope, { orderId }, status ?? 'not_assigned'));
      useDeliveryStore.getState().clearActiveDeliveryIfMatches(orderId);
      verified = true;
      return;
    }
    const store = useDeliveryStore.getState();
    if (store.activeDelivery?.orderId === orderId) {
      store.syncActiveDeliveryStatus(orderId, order.status, Number(order.fare_amount) || 0);
    } else if (!(await restoreDeliveryPointer(orderId))) {
      return;
    } else {
      recordDeliveryStatus(orderId, order.status);
    }
    useDeliveryStore.setState({ recoveredDeliveryOrderId: orderId });
    verified = true;
  } finally {
    deliveryCheckInFlight = false;
    if (verified) {
      deliveryRecoveryRetry.reset();
      setDeliveryRecovery('idle');
    } else {
      // Network or an unexpected answer: never read as "finished".
      setDeliveryRecovery('reconnecting');
      deliveryRecoveryRetry.schedule();
    }
  }
}

/** Re-runs a failed Delivery recovery check now ("Try again"). */
export function retryDeliveryRecovery(customerId: string) {
  deliveryRecoveryRetry.reset();
  deliveryCheckedFor = null;
  void restoreActiveDelivery(customerId);
}

/** Forget the once-per-session check and any pending retry (sign-out). */
export function resetDeliveryIntentCheck() {
  deliveryCheckedFor = null;
  deliveryRecoveryRetry.reset();
  useDeliveryStore.setState({ deliveryRecoveryState: 'idle', recoveredDeliveryOrderId: null });
}
