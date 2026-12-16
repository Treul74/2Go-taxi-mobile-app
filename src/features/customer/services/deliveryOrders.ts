import { isInvalidTokenError } from '@/lib/auth';
import { insforge } from '@/lib/insforge';
import { useAuthStore } from '@/state/authStore';
import type { Location, PaymentMethod, VehicleType } from '@/types';
import type { RideHistoryItem, RideHistoryStatus } from '@/features/customer/types';
import {
  ORDER_UPDATE_COLUMNS,
  resolveCustomerId,
  type AssignedDriver,
  type OrderStatus,
  type OrderUpdatePayload,
} from './orders';

/**
 * Cargo delivery order creation against InsForge, via the server-side
 * create_delivery_order() RPC (migrations/20261213140000_create-delivery-
 * order-function.sql) — never a direct insert into `orders`. The RPC alone
 * authenticates the caller, validates payment method / active vehicle class
 * / pickup+dropoff service-area eligibility, computes the fare through the
 * existing order_creation_fare_trigger, and triggers the existing dispatch
 * engine. This module only calls it and maps its result/errors for the UI.
 */

export interface CreateDeliveryOrderInput {
  /** Generated once per order attempt and reused across retries (see generateUuidV4). */
  idempotencyKey: string;
  pickup: Location;
  dropoff: Location;
  vehicleType: VehicleType;
  paymentMethod: PaymentMethod;
  /** Route distance/duration from Google Maps — the physical trip facts the
   *  server's fare calculation needs. Never a fare computed on the client. */
  distanceKm: number;
  durationMinutes: number;
  recipientName: string;
  recipientPhone: string;
  packageNote?: string;
  pickupComment?: string;
  dropoffComment?: string;
  courierTier?: string;
}

export interface CreatedDeliveryOrder {
  id: string;
  orderNumber: number;
  fareAmount: number;
  status: OrderStatus;
}

interface CreateDeliveryOrderRow {
  order_id: string;
  order_number: number;
  fare_amount: number | string;
  status: OrderStatus;
}

/** Friendly text for the fixed set of messages create_delivery_order() raises. Anything else falls back to the RPC's own message (never a misleading "connection" message for an error the server actually answered). */
const KNOWN_ERROR_MESSAGES: [match: RegExp, friendly: string][] = [
  [/not authenticated as a customer/i, 'You need to be signed in to send a package.'],
  [/only cash payments/i, 'Only cash payments are available right now.'],
  [/vehicle class .* is not active|no active vehicle_classes row/i, 'This courier option is not available right now.'],
  [/pickup location is outside the service area|drop-off location is outside the service area|service not available in this area/i, 'This location is outside our service area right now.'],
  [/pickup location is required|drop-off location is required/i, 'Please set your pickup and drop-off locations first.'],
  [/recipient_name is required/i, "Please enter the recipient's name."],
  [/recipient_phone is required/i, "Please enter the recipient's phone number."],
  [/idempotency key has already been used/i, 'This order was already submitted by someone else. Please try again.'],
];

interface RpcError {
  message?: string;
  code?: string;
}

/**
 * Turns a failed create_delivery_order() call into a message the customer
 * can act on, and tells apart two very different failures that the SDK
 * (@supabase/postgrest-js under the hood) otherwise reports in the same
 * {data: null, error} shape:
 *
 * - A genuine network/transport failure (no request ever reached the
 *   server, e.g. no connectivity, DNS, timeout) -- postgrest-js's own fetch
 *   .catch() reports this with status 0 and an empty error.code (see
 *   PostgrestBuilder.then in @supabase/postgrest-js). This is the only case
 *   that should ever say "check your connection".
 * - An actual RPC error -- the request reached create_delivery_order() and
 *   it raised an exception (RAISE EXCEPTION ... USING ERRCODE = '...'),
 *   which PostgREST reports with a real HTTP status and a Postgres error
 *   code. Every exception message in that function is already
 *   customer-safe text (never raw SQL/schema detail), so an error not on
 *   the known list is shown as-is instead of being mislabeled as a
 *   connection problem.
 *
 * error.code and error.message are logged for diagnostics; never the access
 * token or the recipient's name/phone (the error object never carries them).
 */
function describeDeliveryOrderError(error: RpcError | null, status: number | undefined): string {
  if (!error) return 'Could not place your delivery order. Please try again.';

  const isNetworkFailure = status === 0 && !error.code;
  if (isNetworkFailure) {
    console.error('[createDeliveryOrder] network failure:', error.message);
    return 'Could not reach 2Go. Please check your connection and try again.';
  }

  console.error('[createDeliveryOrder] RPC error:', error.code, error.message);

  const match = KNOWN_ERROR_MESSAGES.find(([pattern]) => pattern.test(error.message ?? ''));
  if (match) return match[1];

  return error.message || 'Could not place your delivery order. Please try again.';
}

/**
 * Creates (or, on a retry with the same idempotencyKey, re-fetches) a
 * delivery order for the signed-in customer. Resolves to an error message
 * (never throws) so the caller can show it and keep the form intact.
 */
export async function createDeliveryOrder(
  input: CreateDeliveryOrderInput
): Promise<{ order: CreatedDeliveryOrder | null; errorMessage: string | null }> {
  const params = {
    p_idempotency_key: input.idempotencyKey,
    p_pickup_address: input.pickup.address,
    p_pickup_lat: input.pickup.latitude,
    p_pickup_lng: input.pickup.longitude,
    p_dropoff_address: input.dropoff.address,
    p_dropoff_lat: input.dropoff.latitude,
    p_dropoff_lng: input.dropoff.longitude,
    p_vehicle_type: input.vehicleType,
    p_payment_method: input.paymentMethod,
    p_trip_distance_km: input.distanceKm,
    p_trip_duration_minutes: Math.round(input.durationMinutes),
    p_recipient_name: input.recipientName,
    p_recipient_phone: input.recipientPhone,
    p_package_note: input.packageNote || null,
    p_pickup_comment: input.pickupComment || null,
    p_dropoff_comment: input.dropoffComment || null,
    p_courier_tier: input.courierTier || null,
  };

  const call = () => insforge.database.rpc('create_delivery_order', params);

  let { data, error, status } = await call();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error, status } = await call());
  }

  if (error) {
    return { order: null, errorMessage: describeDeliveryOrderError(error, status) };
  }

  const row = Array.isArray(data) ? (data[0] as CreateDeliveryOrderRow | undefined) : undefined;
  if (!row) {
    return { order: null, errorMessage: describeDeliveryOrderError(null, status) };
  }

  return {
    order: {
      id: row.order_id,
      orderNumber: row.order_number,
      fareAmount: Number(row.fare_amount) || 0,
      status: row.status,
    },
    errorMessage: null,
  };
}

/**
 * Live status of one delivery order, in the same shape the Order Status
 * screen's realtime channel delivers (OrderUpdatePayload), plus the two
 * delivery-specific fields that screen also needs and the realtime payload
 * doesn't carry: order_number (the "#2GO-..." reference) and
 * trip_duration_minutes (the route duration recorded at creation — see
 * create_delivery_order(), used to derive an honest "on the way" ETA instead
 * of a fabricated one).
 */
export interface DeliveryOrderStatus extends OrderUpdatePayload {
  order_number: number;
  trip_duration_minutes: number | null;
}

/**
 * Full snapshot of one delivery order — everything DeliveryOrderStatus
 * already carries (live status/driver/timestamp fields as of the moment this
 * was called), plus the fields only the Track Delivery map screen needs:
 * pickup/drop-off coordinates+addresses (for the map markers and route),
 * payment_method and vehicle_type, the order's created_at (the "Confirmed"
 * timeline stage's real timestamp), the delivery_details columns
 * (recipient_name/recipient_phone/package_note) and the assigned driver's
 * display details (name/photo/rating/vehicle) — all via reverse embeds in
 * one request (the same embed pattern orders.ts's fetchCustomerOrderHistory
 * already uses for `drivers(...)`/`ratings(...)`), so Track Delivery never
 * needs a second request just to show the courier. Called exactly once per
 * explicit "Track Delivery" tap or manual refresh — see
 * audit_reports/74_passenger-delivery-one-time-tracking_14-12.md.
 */
export interface DeliveryOrderDetail extends DeliveryOrderStatus {
  created_at: string;
  pickup_address: string | null;
  pickup_lat: number | null;
  pickup_lng: number | null;
  dropoff_address: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  payment_method: PaymentMethod | null;
  vehicle_type: VehicleType | null;
  recipient_name: string | null;
  recipient_phone: string | null;
  package_note: string | null;
  pickup_comment: string | null;
  dropoff_comment: string | null;
  driver: AssignedDriver | null;
}

interface DeliveryDetailsRow {
  recipient_name: string | null;
  recipient_phone: string | null;
  package_note: string | null;
  pickup_comment: string | null;
  dropoff_comment: string | null;
}

interface DeliveryDriverRow {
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

interface DeliveryOrderDetailRow extends DeliveryOrderStatus {
  created_at: string;
  pickup_address: string | null;
  pickup_lat: number | null;
  pickup_lng: number | null;
  dropoff_address: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  payment_method: PaymentMethod | null;
  vehicle_type: VehicleType | null;
  delivery_details: DeliveryDetailsRow[] | DeliveryDetailsRow | null;
  drivers: DeliveryDriverRow[] | DeliveryDriverRow | null;
}

/**
 * One-time full snapshot of a delivery order for the Track Delivery screen:
 * order status/timestamps, pickup/drop-off, recipient/package info and the
 * assigned courier's display details, all in a single request. Callers
 * decide when to call this (once on explicit "Track Delivery", once per
 * manual refresh) — this function itself never polls or subscribes. Returns
 * null on any error or missing row — never throws.
 */
export async function fetchDeliveryOrderDetail(orderId: string): Promise<DeliveryOrderDetail | null> {
  const { data, error } = await insforge.database
    .from('orders')
    .select(
      `${ORDER_UPDATE_COLUMNS}, dropoff_arrived_at, order_number, trip_duration_minutes, created_at, pickup_address, pickup_lat, pickup_lng, dropoff_address, dropoff_lat, dropoff_lng, payment_method, vehicle_type, delivery_details(recipient_name, recipient_phone, package_note, pickup_comment, dropoff_comment), drivers(id, first_name, last_name, phone_number, profile_photo_url, rating, total_completed_rides, vehicle_make, vehicle_model, license_plate)`
    )
    .eq('id', orderId)
    .maybeSingle<DeliveryOrderDetailRow>();

  if (error || !data) return null;

  const { delivery_details, drivers, ...order } = data;
  const details = Array.isArray(delivery_details) ? delivery_details[0] : delivery_details;
  const driverRow = Array.isArray(drivers) ? drivers[0] : drivers;

  return {
    ...order,
    recipient_name: details?.recipient_name ?? null,
    recipient_phone: details?.recipient_phone ?? null,
    package_note: details?.package_note ?? null,
    pickup_comment: details?.pickup_comment ?? null,
    dropoff_comment: details?.dropoff_comment ?? null,
    dropoff_arrived_at: order.dropoff_arrived_at ?? null,
    driver: driverRow
      ? {
          driver: {
            id: driverRow.id,
            name: `${driverRow.first_name} ${driverRow.last_name}`.trim(),
            phone: driverRow.phone_number,
            avatar: driverRow.profile_photo_url ?? undefined,
            rating: Number(driverRow.rating) || 0,
            tripsCompleted: driverRow.total_completed_rides ?? 0,
          },
          vehicle: {
            model: [driverRow.vehicle_make, driverRow.vehicle_model].filter(Boolean).join(' '),
            color: '',
            plate: driverRow.license_plate ?? '',
          },
        }
      : null,
  };
}

/** Rows loaded per delivery-history page — same page size as Taxi's own fetchCustomerOrderHistory. */
export const DELIVERY_HISTORY_PAGE_SIZE = 20;

interface DeliveryHistoryDetailsRow {
  recipient_name: string | null;
  package_note: string | null;
}

interface DeliveryHistoryRow {
  id: string;
  order_number: number;
  status: OrderStatus;
  pickup_address: string | null;
  pickup_lat: number | null;
  pickup_lng: number | null;
  dropoff_address: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  fare_amount: number | string | null;
  vehicle_type: VehicleType | null;
  created_at: string;
  completed_at: string | null;
  cancelled_at: string | null;
  delivery_details: DeliveryHistoryDetailsRow[] | DeliveryHistoryDetailsRow | null;
  drivers: DeliveryDriverRow[] | DeliveryDriverRow | null;
}

/**
 * One page of the customer's completed/cancelled delivery orders, newest
 * first — the delivery counterpart of orders.ts's fetchCustomerOrderHistory,
 * filtered on order_type = 'delivery' so a Taxi ride never appears here (and,
 * with that function's own order_type = 'ride' filter, a delivery never
 * appears there either — see audit_reports/75). Returns RideHistoryItem
 * directly (mode: 'delivery') so the Activity screen can merge both lists
 * for display without a second mapping step; the recipient's courier is
 * carried in the same `driver` field Taxi uses, via the same drivers(...)
 * embed fetchDeliveryOrderDetail already relies on, so RideListItem's
 * existing "driver info" block renders it with no extra code.
 */
export async function fetchDeliveryOrderHistory(
  options: { limit?: number; offset?: number } = {}
): Promise<RideHistoryItem[]> {
  const { limit = DELIVERY_HISTORY_PAGE_SIZE, offset = 0 } = options;
  const customerId = await resolveCustomerId();
  if (!customerId) return [];

  const { data, error } = await insforge.database
    .from('orders')
    .select(
      'id, order_number, status, pickup_address, pickup_lat, pickup_lng, dropoff_address, dropoff_lat, dropoff_lng, fare_amount, vehicle_type, created_at, completed_at, cancelled_at, delivery_details(recipient_name, package_note), drivers(id, first_name, last_name, phone_number, profile_photo_url, rating, total_completed_rides)'
    )
    .eq('customer_id', customerId)
    .eq('order_type', 'delivery')
    .in('status', ['completed', 'cancelled'])
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)
    .returns<DeliveryHistoryRow[]>();

  if (error || !data) return [];

  return data.map((row): RideHistoryItem => {
    const details = Array.isArray(row.delivery_details) ? row.delivery_details[0] : row.delivery_details;
    const driverRow = Array.isArray(row.drivers) ? row.drivers[0] : row.drivers;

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
      driver: driverRow
        ? {
            id: driverRow.id,
            name: `${driverRow.first_name} ${driverRow.last_name}`.trim(),
            phone: driverRow.phone_number,
            avatar: driverRow.profile_photo_url ?? undefined,
            rating: Number(driverRow.rating) || 0,
            tripsCompleted: driverRow.total_completed_rides ?? 0,
          }
        : undefined,
      vehicleType: row.vehicle_type ?? 'bike',
      mode: 'delivery',
      orderNumber: row.order_number,
      recipientName: details?.recipient_name ?? undefined,
    };
  });
}
