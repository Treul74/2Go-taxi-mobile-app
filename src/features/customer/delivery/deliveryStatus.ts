import type { DeliveryOrderStatus } from '@/features/customer/services/deliveryOrders';
import type { OrderStatus } from '@/features/customer/services/orders';
import type { PaymentMethod } from '@/types';

/**
 * Shared delivery-order status logic — used by both the Order Status screen
 * (DeliveryConfirmationScreen) and Track Delivery (DeliveryTrackScreen), so
 * the two never drift into separately-maintained copies of the same stage
 * rules. Every function here reads only real order fields; none of it
 * fabricates a timestamp or progress state.
 */

/** Statuses after which a delivery screen stops listening for updates. */
export const TERMINAL_STATUSES: OrderStatus[] = ['completed', 'cancelled', 'expired'];

/** The 5 customer-facing delivery stages, in order. The first means the request was received -- not that a courier accepted it. */
export const TIMELINE_LABELS = ['Requested', 'Pickup', 'On the way', 'Arrived', 'Delivered'];

/** Shown while a delivery order is 'pending' (created, dispatch searching). */
export const FINDING_COURIER_LABEL = 'Finding a courier…';

/** The order fields the stage rules read. */
type StageFields = Pick<
  DeliveryOrderStatus,
  'status' | 'accepted_at' | 'driver_arrived_at' | 'trip_started_at' | 'dropoff_arrived_at' | 'completed_at'
>;

/**
 * How many of the 5 timeline stages have been reached. Each stage maps to
 * one authoritative backend milestone (orders.status never gets a separate
 * value for drop-off arrival -- it stays 'in_progress'):
 *   Requested  -> order exists ('pending')
 *   Pickup     -> 'accepted' (accepted_at)
 *   On the way -> 'in_progress' (trip_started_at)
 *   Arrived    -> dropoff_arrived_at set while 'in_progress'
 *                 (migrations/20261214162022_driver-delivery-lifecycle-dropoff-arrival.sql)
 *   Delivered  -> 'completed' (completed_at)
 */
export function completedStageCount(order: StageFields): number {
  switch (order.status) {
    case 'pending':
      return 1;
    case 'accepted':
      return 2;
    case 'in_progress':
      return order.dropoff_arrived_at ? 4 : 3;
    case 'completed':
      return 5;
    default:
      return 0; // cancelled / expired — timeline isn't shown
  }
}

/**
 * Real backend time each stage was reached, or null if it hasn't been (or
 * the backend never recorded it). Never substitutes another stage's time.
 */
export function stageReachedAt(order: StageFields & { created_at?: string | null }, index: number): string | null {
  switch (index) {
    case 0:
      return order.created_at ?? null;
    case 1:
      return order.accepted_at;
    case 2:
      return order.trip_started_at;
    case 3:
      return order.dropoff_arrived_at ?? null;
    case 4:
      return order.status === 'completed' ? order.completed_at : null;
    default:
      return null;
  }
}

/** Customer-facing description for each stage; the Pickup copy changes once the courier is actually at pickup. */
export function stageDescription(order: StageFields, index: number): string {
  switch (index) {
    case 0:
      return 'Your delivery request has been received.';
    case 1:
      return order.driver_arrived_at
        ? 'Your courier is at the pickup point.'
        : 'Your courier is heading to collect your package.';
    case 2:
      return 'Your package has been collected and is on its way.';
    case 3:
      return "Your courier has reached the recipient's location.";
    case 4:
      return 'Your package has been successfully delivered.';
    default:
      return '';
  }
}

/** Minutes remaining derived only from real fields already on the order —
 * never a fabricated range. Returns null when nothing meaningful can be
 * computed (still searching, at pickup, or already at drop-off). */
export function minutesRemaining(order: DeliveryOrderStatus): number | null {
  if (order.status === 'accepted') {
    if (order.driver_arrived_at) return null;
    return order.estimated_arrival_minutes ?? null;
  }
  if (order.status === 'in_progress' && !order.dropoff_arrived_at && order.trip_started_at && order.trip_duration_minutes != null) {
    const elapsedMin = (Date.now() - new Date(order.trip_started_at).getTime()) / 60000;
    return Math.max(1, Math.round(order.trip_duration_minutes - elapsedMin));
  }
  return null;
}

export function etaLabel(order: DeliveryOrderStatus): string {
  if (order.status === 'pending') return FINDING_COURIER_LABEL;
  if (order.status === 'accepted' && order.driver_arrived_at) return 'Courier at pickup';
  if (order.status === 'in_progress' && order.dropoff_arrived_at) return 'Courier at drop-off';
  const minutes = minutesRemaining(order);
  if (minutes == null) {
    return order.status === 'in_progress' ? 'On the way' : 'Calculating…';
  }
  return `${minutes} min`;
}

export interface StatusCopy {
  headline: string;
  subtext: string;
}

export function statusCopy(order: DeliveryOrderStatus, orderNumber: number): StatusCopy {
  const ref = `#2GO-${orderNumber}`;
  switch (order.status) {
    // 'pending' = the order exists and dispatch is searching. No courier has
    // accepted yet, so nothing here may read as a confirmed booking.
    case 'pending':
      return {
        headline: FINDING_COURIER_LABEL,
        subtext: `Request ${ref} was received. 2Go is searching for an available courier near your pickup point.`,
      };
    // 'accepted' = a courier accepted and is assigned (the only point a
    // courier is "found").
    case 'accepted':
      return order.driver_arrived_at
        ? { headline: 'Courier Has Arrived', subtext: `Your courier is at the pickup point for request ${ref}.` }
        : { headline: 'Courier Found!', subtext: `A courier accepted request ${ref} and is heading to the pickup point.` };
    case 'in_progress':
      return order.dropoff_arrived_at
        ? { headline: 'Courier At Drop-off', subtext: `Your courier has reached the recipient for request ${ref}.` }
        : { headline: 'Package On The Way', subtext: `Your package for request ${ref} is on its way to its destination.` };
    case 'completed':
      return { headline: 'Package Delivered!', subtext: `Request ${ref} has been delivered successfully.` };
    case 'cancelled':
      return {
        headline: 'Delivery Cancelled',
        subtext: order.cancellation_reason
          ? `Request ${ref} was cancelled: ${order.cancellation_reason}.`
          : `Request ${ref} was cancelled.`,
      };
    case 'expired':
    default:
      return {
        headline: 'No Courier Found',
        subtext: `We couldn't find a courier for request ${ref} in time. Please try again.`,
      };
  }
}

const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: 'Cash',
  mobile_money: 'Mobile Money',
  card: 'Card',
};

/** Friendly label for a delivery order's payment method — mirrors PaymentMethodModal's own labels (never a raw DB value shown to the passenger). */
export function paymentMethodLabel(method: string | null | undefined): string {
  if (!method) return '—';
  return PAYMENT_METHOD_LABELS[method as PaymentMethod] ?? method;
}
