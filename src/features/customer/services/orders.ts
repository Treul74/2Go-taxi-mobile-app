import { isInvalidTokenError } from '@/lib/auth';
import { insforge } from '@/lib/insforge';
import { useAuthStore } from '@/state/authStore';
import { useUserStore } from '@/state/userStore';
import type { DriverInfo, Location, PaymentMethod, VehicleType } from '@/types';
import type { CancellationReason, RideHistoryItem, RideHistoryStatus } from '@/features/customer/types';
import { fetchCustomerAccount } from '@/services/accounts';

/**
 * The signed-in customer's id, reused from userStore (populated once at
 * startup by loadAccounts()) instead of re-querying `customers` on every
 * call. Falls back to a fresh fetchCustomerAccount() lookup only when the
 * cached id is genuinely unavailable (e.g. the store hasn't hydrated yet) --
 * never a second source of truth, just a last resort.
 */
export async function resolveCustomerId(): Promise<string | null> {
  const cached = useUserStore.getState().customerAccount?.id;
  if (cached) return cached;
  const customer = await fetchCustomerAccount();
  return customer?.id ?? null;
}

/**
 * Customer-side order lifecycle against InsForge.
 *
 * An order row is inserted as 'pending'; every subsequent UPDATE on the row is
 * published by the order_realtime_trigger to the `order:<order-id>` realtime
 * channel as an 'order_updated' event, which drives the customer's status UI
 * (pending → accepted → in_progress → completed / cancelled).
 */

export type OrderStatus =
  | 'pending'
  | 'accepted'
  | 'in_progress'
  | 'completed'
  | 'cancelled'
  | 'expired';

/** Minutes a 'pending' order stays open before the expiry sweep marks it 'expired'. */
const ORDER_EXPIRY_MINUTES = 3;

/** Payload published by public.notify_order_update() on every orders UPDATE. */
export interface OrderUpdatePayload {
  id: string;
  status: OrderStatus;
  driver_id: string | null;
  driver_heading: number | null;
  driver_current_lat: number | null;
  driver_current_lng: number | null;
  estimated_arrival_minutes: number | null;
  distance_to_pickup_km: number | null;
  trip_started_at: string | null;
  driver_arrived_at: string | null;
  accepted_at: string | null;
  completed_at: string | null;
  /** Delivery only: the courier confirmed arrival at drop-off (status stays 'in_progress'). Not in ORDER_UPDATE_COLUMNS, so Taxi's poll never selects it. */
  dropoff_arrived_at?: string | null;
  fare_amount: number | string | null;
  updated_at: string | null;
  /** 'driver' while an order is back in dispatch after its driver cancelled. */
  cancelled_by?: 'customer' | 'driver' | 'system' | null;
  cancellation_reason?: string | null;
  /** How many times an assigned driver cancelled and the order was re-dispatched. */
  reassignment_count?: number | null;
  /** Set when the search ended without a driver ('no_drivers_available'). */
  expired_reason?: string | null;
}

/** Columns of an order row that mirror the realtime payload (used by the polling fallback). Exported so deliveryOrders.ts's own status fetchers (pending/accepted/in_progress recovery + detail lookup for the Order Status screen) select the exact same shape instead of a second, divergent column list. */
export const ORDER_UPDATE_COLUMNS =
  'id, status, driver_id, driver_heading, driver_current_lat, driver_current_lng, estimated_arrival_minutes, distance_to_pickup_km, trip_started_at, driver_arrived_at, accepted_at, completed_at, fare_amount, updated_at, cancelled_by, cancellation_reason, reassignment_count, expired_reason';

/** Result codes returned by customer_cancel_order. */
export type CustomerCancelCode =
  | 'OK'
  | 'ALREADY_CANCELLED'
  | 'INVALID_REASON'
  | 'NOT_CUSTOMER'
  | 'NOT_FOUND'
  | 'TRIP_IN_PROGRESS'
  | 'ORDER_COMPLETED'
  | 'ORDER_CLOSED';

export interface CreateOrderInput {
  pickup: Location;
  dropoff: Location;
  vehicleType: VehicleType;
  paymentMethod: PaymentMethod;
  distanceKm: number;
  durationMinutes: number;
}

export interface CreatedOrder {
  id: string;
  status: OrderStatus;
  fareAmount: number;
}

interface InsertedOrderRow {
  id: string;
  status: OrderStatus;
  fare_amount: number | string;
}

/**
 * Inserts a pending order for the logged-in customer. customer_id is resolved
 * from the current session (customers row via auth_id).
 */
export async function createOrder(
  input: CreateOrderInput
): Promise<{ order: CreatedOrder | null; errorMessage: string | null }> {
  const customerId = await resolveCustomerId();
  if (!customerId) {
    return { order: null, errorMessage: 'You need to be signed in to book a ride.' };
  }

  const expiresAt = new Date(Date.now() + ORDER_EXPIRY_MINUTES * 60 * 1000).toISOString();

  const { data, error } = await insforge.database
    .from('orders')
    .insert([
      {
        customer_id: customerId,
        status: 'pending',
        pickup_address: input.pickup.address,
        pickup_lat: input.pickup.latitude,
        pickup_lng: input.pickup.longitude,
        dropoff_address: input.dropoff.address,
        dropoff_lat: input.dropoff.latitude,
        dropoff_lng: input.dropoff.longitude,
        vehicle_type: input.vehicleType,
        payment_method: input.paymentMethod,
        trip_distance_km: input.distanceKm,
        trip_duration_minutes: Math.round(input.durationMinutes),
        expires_at: expiresAt,
      },
    ])
    .select('id, status, fare_amount')
    .single<InsertedOrderRow>();

  if (error || !data) {
    return {
      order: null,
      errorMessage: error?.message ?? 'Could not create your booking. Please try again.',
    };
  }

  return {
    order: {
      id: data.id,
      status: data.status,
      fareAmount: Number(data.fare_amount) || 0,
    },
    errorMessage: null,
  };
}

/**
 * Cancels the customer's order through customer_cancel_order, which checks
 * the order is still searching or assigned (never in progress or finished),
 * stores the reason and server time, and closes any open driver offer.
 * A retry of an already-cancelled order reports success.
 */
export async function cancelOrder(
  orderId: string,
  reason?: CancellationReason
): Promise<{ code: CustomerCancelCode | null; errorMessage: string | null }> {
  const cancel = () =>
    insforge.database.rpc('customer_cancel_order', { p_order_id: orderId, p_reason: reason ?? null });

  let { data, error } = await cancel();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await cancel());
  }

  if (error) return { code: null, errorMessage: error.message };
  const code = data as CustomerCancelCode;
  if (code === 'OK' || code === 'ALREADY_CANCELLED') return { code, errorMessage: null };
  return { code, errorMessage: `Could not cancel the ride (${code}).` };
}

/** Current state of one of the customer's orders, in the realtime payload's shape (polling fallback). */
export async function fetchOrderUpdate(orderId: string): Promise<OrderUpdatePayload | null> {
  const { data, error } = await insforge.database
    .from('orders')
    .select(ORDER_UPDATE_COLUMNS)
    .eq('id', orderId)
    .maybeSingle<OrderUpdatePayload>();

  if (error || !data) return null;
  return data;
}

/** Updates an active order's pickup location after the customer edits it during matching. */
export async function updateOrderPickup(orderId: string, pickup: Location): Promise<string | null> {
  const { error } = await insforge.database
    .from('orders')
    .update({
      pickup_address: pickup.address,
      pickup_lat: pickup.latitude,
      pickup_lng: pickup.longitude,
      updated_at: new Date().toISOString(),
    })
    .eq('id', orderId);

  return error ? error.message : null;
}

// One realtime listener per subscribed order, so unsubscribing one order does
// not detach another order's handler.
const orderListeners = new Map<string, (payload: OrderUpdatePayload) => void>();

/** True while this order's realtime listener is attached (subscribe succeeded and not yet left). */
export function isSubscribedToOrder(orderId: string): boolean {
  return orderListeners.has(orderId);
}

/**
 * Subscribes to the order's realtime channel and invokes onUpdate for every
 * 'order_updated' event. Returns an error message, or null on success (or if
 * already subscribed). Never throws: a socket or authorization failure is
 * returned as a message so the caller can fall back to polling.
 */
export async function subscribeToOrderUpdates(
  orderId: string,
  onUpdate: (update: OrderUpdatePayload) => void
): Promise<string | null> {
  if (orderListeners.has(orderId)) return null;

  try {
    await insforge.realtime.connect();
    const response = await insforge.realtime.subscribe(`order:${orderId}`);
    if (!response.ok) {
      return response.error?.message ?? 'Could not subscribe to order updates.';
    }
  } catch (error) {
    return error instanceof Error ? error.message : 'Could not connect to realtime.';
  }

  const listener = (payload: OrderUpdatePayload) => {
    if (payload?.id === orderId) onUpdate(payload);
  };
  orderListeners.set(orderId, listener);
  insforge.realtime.on('order_updated', listener);
  return null;
}

/** Detaches the order's listener and leaves its realtime channel. */
export function unsubscribeFromOrder(orderId: string): void {
  const listener = orderListeners.get(orderId);
  if (listener) {
    insforge.realtime.off('order_updated', listener);
    orderListeners.delete(orderId);
  }
  insforge.realtime.unsubscribe(`order:${orderId}`);
}

interface OrderHistoryDriverRow {
  id: string;
  first_name: string;
  last_name: string;
  phone_number: string;
  profile_photo_url: string | null;
  rating: number | string | null;
  total_completed_rides: number | null;
}

interface OrderHistoryRatingRow {
  rating: number;
}

interface OrderHistoryRow {
  id: string;
  status: OrderStatus;
  pickup_address: string | null;
  pickup_lat: number | null;
  pickup_lng: number | null;
  dropoff_address: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  fare_amount: number | string | null;
  base_fare: number | string | null;
  vehicle_type: VehicleType | null;
  trip_started_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  drivers: OrderHistoryDriverRow | null;
  ratings: OrderHistoryRatingRow[] | OrderHistoryRatingRow | null;
}

/** The logged-in customer's completed and cancelled orders, newest first. */
/** Rides loaded per history page. */
export const RIDE_HISTORY_PAGE_SIZE = 20;

/** One page of the customer's completed/cancelled orders, newest first. */
export async function fetchCustomerOrderHistory(
  options: { limit?: number; offset?: number } = {}
): Promise<RideHistoryItem[]> {
  const { limit = RIDE_HISTORY_PAGE_SIZE, offset = 0 } = options;
  const customerId = await resolveCustomerId();
  if (!customerId) return [];

  const { data, error } = await insforge.database
    .from('orders')
    .select(
      'id, status, pickup_address, pickup_lat, pickup_lng, dropoff_address, dropoff_lat, dropoff_lng, fare_amount, base_fare, vehicle_type, trip_started_at, completed_at, cancelled_at, created_at, drivers(id, first_name, last_name, phone_number, profile_photo_url, rating, total_completed_rides), ratings(rating)'
    )
    .eq('customer_id', customerId)
    .eq('order_type', 'ride')
    .in('status', ['completed', 'cancelled'])
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)
    .returns<OrderHistoryRow[]>();

  if (error || !data) return [];

  return data.map((row): RideHistoryItem => {
    const ratingRow = Array.isArray(row.ratings) ? row.ratings[0] : row.ratings;
    const durationMinutes =
      row.trip_started_at && row.completed_at
        ? Math.max(
            0,
            Math.round(
              (new Date(row.completed_at).getTime() - new Date(row.trip_started_at).getTime()) / 60000
            )
          )
        : undefined;

    return {
      id: row.id,
      date: new Date(row.completed_at ?? row.cancelled_at ?? row.created_at),
      pickup: {
        latitude: row.pickup_lat ?? 0,
        longitude: row.pickup_lng ?? 0,
        address: row.pickup_address ?? '',
      },
      destination: {
        latitude: row.dropoff_lat ?? 0,
        longitude: row.dropoff_lng ?? 0,
        address: row.dropoff_address ?? '',
      },
      status: row.status as RideHistoryStatus,
      fare: row.fare_amount != null ? Number(row.fare_amount) : undefined,
      baseFare: row.base_fare != null ? Number(row.base_fare) : undefined,
      driver: row.drivers
        ? {
            id: row.drivers.id,
            name: `${row.drivers.first_name} ${row.drivers.last_name}`.trim(),
            phone: row.drivers.phone_number,
            avatar: row.drivers.profile_photo_url ?? undefined,
            rating: Number(row.drivers.rating) || 0,
            tripsCompleted: row.drivers.total_completed_rides ?? 0,
          }
        : undefined,
      vehicleType: row.vehicle_type ?? 'economy',
      mode: 'taxi',
      rating: ratingRow?.rating,
      duration: durationMinutes,
    };
  });
}

interface AssignedDriverRow {
  id: string;
  first_name: string;
  last_name: string;
  phone_number: string;
  profile_photo_url: string | null;
  rating: number | string | null;
  total_completed_rides: number | null;
  vehicle_make: string | null;
  vehicle_model: string | null;
  license_plate: string | null;
}

export interface AssignedDriver {
  driver: DriverInfo;
  vehicle: { model: string; color: string; plate: string };
}

/** Display details of the driver assigned to one of the customer's orders. */
export async function fetchOrderDriver(driverId: string): Promise<AssignedDriver | null> {
  const { data, error } = await insforge.database
    .from('drivers')
    .select(
      'id, first_name, last_name, phone_number, profile_photo_url, rating, total_completed_rides, vehicle_make, vehicle_model, license_plate'
    )
    .eq('id', driverId)
    .maybeSingle<AssignedDriverRow>();

  if (error || !data) return null;

  return {
    driver: {
      id: data.id,
      name: `${data.first_name} ${data.last_name}`.trim(),
      phone: data.phone_number,
      avatar: data.profile_photo_url ?? undefined,
      rating: Number(data.rating) || 0,
      tripsCompleted: data.total_completed_rides ?? 0,
    },
    vehicle: {
      model: [data.vehicle_make, data.vehicle_model].filter(Boolean).join(' '),
      color: '',
      plate: data.license_plate ?? '',
    },
  };
}

/** The customer's open order (searching, assigned or on trip), as read back on app start. */
export interface ActiveCustomerOrder extends OrderUpdatePayload {
  pickup_address: string | null;
  pickup_lat: number | null;
  pickup_lng: number | null;
  dropoff_address: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  vehicle_type: VehicleType | null;
  payment_method: string | null;
  expires_at: string | null;
  created_at: string;
}

const ACTIVE_CUSTOMER_ORDER_COLUMNS = `${ORDER_UPDATE_COLUMNS}, pickup_address, pickup_lat, pickup_lng, dropoff_address, dropoff_lat, dropoff_lng, vehicle_type, payment_method, expires_at, created_at`;

/**
 * Reads back the customer's newest open order of `orderType` so a restarted
 * or crashed app can resume it. Scoped by type: a Delivery order must never
 * be resumed as a Taxi ride (or vice versa). A 'pending' order whose search
 * window already ended is not returned (the server is about to expire it).
 * `order` is null when there is nothing to resume; `errorMessage` is set on a
 * failed request.
 */
export async function fetchActiveCustomerOrder(
  customerId: string,
  orderType: 'ride' | 'delivery'
): Promise<{ order: ActiveCustomerOrder | null; errorMessage: string | null }> {
  const fetchOrder = () =>
    insforge.database
      .from('orders')
      .select(ACTIVE_CUSTOMER_ORDER_COLUMNS)
      .eq('customer_id', customerId)
      .eq('order_type', orderType)
      .in('status', ['pending', 'accepted', 'in_progress'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle<ActiveCustomerOrder>();

  let { data, error } = await fetchOrder();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await fetchOrder());
  }

  if (error) return { order: null, errorMessage: error.message };
  if (!data) return { order: null, errorMessage: null };
  if (data.status === 'pending' && data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) {
    return { order: null, errorMessage: null };
  }
  return { order: data, errorMessage: null };
}

/**
 * Reads one Taxi order of the signed-in customer by id, in any status -- the
 * recovery check for a locally recorded booking. RLS limits it to the
 * customer's own orders, so `order` null with no error means "not yours or
 * gone". `errorMessage` is set on a failed request (never read as "gone").
 */
export async function fetchCustomerOrderById(
  orderId: string,
  orderType: 'ride' | 'delivery' = 'ride'
): Promise<{ order: ActiveCustomerOrder | null; errorMessage: string | null }> {
  const fetchOrder = () =>
    insforge.database
      .from('orders')
      .select(ACTIVE_CUSTOMER_ORDER_COLUMNS)
      .eq('id', orderId)
      .eq('order_type', orderType)
      .maybeSingle<ActiveCustomerOrder>();

  let { data, error } = await fetchOrder();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await fetchOrder());
  }
  if (error) return { order: null, errorMessage: error.message };
  return { order: data ?? null, errorMessage: null };
}
