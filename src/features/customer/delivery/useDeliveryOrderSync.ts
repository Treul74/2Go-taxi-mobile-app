import { fetchDeliveryOrderDetail, type DeliveryOrderDetail } from '@/features/customer/services/deliveryOrders';
import {
  isSubscribedToOrder,
  subscribeToOrderUpdates,
  unsubscribeFromOrder,
  type OrderUpdatePayload,
} from '@/features/customer/services/orders';
import { insforge } from '@/lib/insforge';
import { useDeliveryStore } from '@/state';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { TERMINAL_STATUSES } from './deliveryStatus';

/**
 * Keeps one delivery order current on the Customer's Delivery screens
 * (Order Status, Track Delivery) without polling and without live location:
 *
 * - One read when the screen gains focus.
 * - While focused and the order is still open, it listens on the order's
 *   existing `order:<id>` realtime channel. The Driver's telemetry pings
 *   publish on that channel every few seconds; those are ignored. Only a
 *   change to a lifecycle milestone (status, assigned Driver, accepted /
 *   arrived / started / drop-off arrival / completed, cancellation, expiry)
 *   triggers one fresh read, which also brings the assigned Driver's name,
 *   rating and phone.
 * - Recovery: one catch-up read after the channel is joined, after the
 *   realtime socket reconnects (events may have been missed while offline),
 *   and when the app returns to the foreground. If the channel could not be
 *   joined, joining is retried every 30 s (a socket attempt, not a database
 *   read) until it succeeds.
 * - Stops listening on blur, unmount, or once the order is completed,
 *   cancelled or expired.
 */

/** Fields whose change means the Customer-facing stage may have moved. */
const MILESTONE_KEYS = [
  'status',
  'driver_id',
  'accepted_at',
  'driver_arrived_at',
  'trip_started_at',
  'dropoff_arrived_at',
  'completed_at',
  'cancelled_by',
  'expired_reason',
] as const;

const REJOIN_RETRY_MS = 30_000;

function normalize(key: string, value: unknown): string {
  if (value == null) return '';
  if (key.endsWith('_at')) {
    const ms = new Date(String(value)).getTime();
    return Number.isNaN(ms) ? String(value) : String(ms);
  }
  return String(value);
}

/** True if the event changes any milestone the payload actually carries (a missing key is never read as a change). */
function hasMilestoneChange(update: OrderUpdatePayload, current: DeliveryOrderDetail | null): boolean {
  if (!current) return true;
  const payload = update as unknown as Record<string, unknown>;
  const known = current as unknown as Record<string, unknown>;
  return MILESTONE_KEYS.some((key) => key in payload && normalize(key, payload[key]) !== normalize(key, known[key]));
}

// One realtime subscription per order, shared by every mounted Delivery
// screen for that order (Order Status and Track Delivery can both be in the
// stack). The channel is left only when the last screen lets go, so one
// screen's blur can never detach the other's listener.
const handlersByOrder = new Map<string, Set<(update: OrderUpdatePayload) => void>>();
const joinsInFlight = new Map<string, Promise<boolean>>();

async function joinOrderChannel(orderId: string): Promise<boolean> {
  if (isSubscribedToOrder(orderId)) return true;
  let join = joinsInFlight.get(orderId);
  if (!join) {
    join = subscribeToOrderUpdates(orderId, (update) => {
      handlersByOrder.get(orderId)?.forEach((handler) => handler(update));
    })
      .then((error) => !error)
      .finally(() => joinsInFlight.delete(orderId));
    joinsInFlight.set(orderId, join);
  }
  const joined = await join;
  if (joined && !handlersByOrder.get(orderId)?.size) {
    // Every screen let go while the join was in flight.
    unsubscribeFromOrder(orderId);
    return false;
  }
  return joined;
}

function addOrderHandler(orderId: string, handler: (update: OrderUpdatePayload) => void) {
  const handlers = handlersByOrder.get(orderId) ?? new Set();
  handlers.add(handler);
  handlersByOrder.set(orderId, handlers);
}

function removeOrderHandler(orderId: string, handler: (update: OrderUpdatePayload) => void) {
  const handlers = handlersByOrder.get(orderId);
  if (!handlers) return;
  handlers.delete(handler);
  if (handlers.size > 0) return;
  handlersByOrder.delete(orderId);
  if (isSubscribedToOrder(orderId)) unsubscribeFromOrder(orderId);
}

export function useDeliveryOrderSync(orderId: string | undefined) {
  const [order, setOrder] = useState<DeliveryOrderDetail | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const syncActiveDeliveryStatus = useDeliveryStore((s) => s.syncActiveDeliveryStatus);

  const orderRef = useRef<DeliveryOrderDetail | null>(null);
  const inFlightRef = useRef(false);
  const rerunRef = useRef(false);

  /** One read of the order; a read requested while one is running is coalesced into a single follow-up read. */
  const load = useCallback(async () => {
    if (!orderId) return;
    if (inFlightRef.current) {
      rerunRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      do {
        rerunRef.current = false;
        const snapshot = await fetchDeliveryOrderDetail(orderId);
        if (snapshot) {
          orderRef.current = snapshot;
          setOrder(snapshot);
          // Keeps the Activity banner pointer and the recovery record in
          // step with what the backend just confirmed.
          syncActiveDeliveryStatus(orderId, snapshot.status, Number(snapshot.fare_amount) || 0);
        }
      } while (rerunRef.current);
    } finally {
      inFlightRef.current = false;
    }
  }, [orderId, syncActiveDeliveryStatus]);

  const refresh = useCallback(async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      await load();
    } finally {
      setIsRefreshing(false);
    }
  }, [isRefreshing, load]);

  const isTerminal = order != null && TERMINAL_STATUSES.includes(order.status);

  // One read each time the screen gains focus (also for a finished order,
  // opened from Activity history, so it shows its final state).
  useFocusEffect(
    useCallback(() => {
      if (orderId) void load();
    }, [orderId, load])
  );

  // Live milestone updates, only while focused and the order is still open.
  useFocusEffect(
    useCallback(() => {
      if (!orderId || isTerminal) return;

      let active = true;
      const handleUpdate = (update: OrderUpdatePayload) => {
        if (active && hasMilestoneChange(update, orderRef.current)) void load();
      };
      addOrderHandler(orderId, handleUpdate);

      const attach = async () => {
        const joined = await joinOrderChannel(orderId);
        // Catch up on anything that changed before the channel was joined.
        if (joined && active) void load();
      };

      // Socket.io reconnects on its own and the SDK rejoins its channels,
      // but events published while offline are lost: read once.
      const handleReconnect = () => {
        if (active) void attach();
      };

      void attach().then(() => {
        if (active) insforge.realtime.on('connect', handleReconnect);
      });

      const appStateSub = AppState.addEventListener('change', (next) => {
        if (next !== 'active' || !active) return;
        if (isSubscribedToOrder(orderId)) void load();
        else void attach();
      });

      const rejoinTimer = setInterval(() => {
        if (active && !isSubscribedToOrder(orderId)) void attach();
      }, REJOIN_RETRY_MS);

      return () => {
        active = false;
        clearInterval(rejoinTimer);
        appStateSub.remove();
        insforge.realtime.off('connect', handleReconnect);
        removeOrderHandler(orderId, handleUpdate);
      };
    }, [orderId, isTerminal, load])
  );

  return { order, isRefreshing, refresh };
}
