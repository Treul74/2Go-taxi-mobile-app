import { isInvalidTokenError } from '@/lib/auth';
import { insforge } from '@/lib/insforge';
import { useAuthStore } from '@/state/authStore';
import type { VehicleType } from '@/types';

/**
 * Driver-side dispatch offers and trip updates against InsForge.
 *
 * Orders are no longer broadcast to drivers. The server offers each order to
 * one driver at a time, nearest first (see the sequential-driver-dispatch
 * migration): a driver polls fetchCurrentOffer() and answers with
 * acceptOffer() / declineOffer(). An unanswered offer times out server-side
 * and moves to the next driver.
 */

/** The calling driver's open offer, as returned by get_my_dispatch_offer_v3. */
export interface DispatchOfferPayload {
  offer_id: string;
  order_id: string;
  seconds_remaining: number;
  pickup_distance_km: number | string | null;
  pickup_address: string | null;
  pickup_lat: number | null;
  pickup_lng: number | null;
  dropoff_address: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  fare_amount: number | string;
  vehicle_type: VehicleType | null;
  payment_method: string | null;
  customer_first_name: string | null;
  customer_rating: number | string | null;
  // 'ride' (Taxi) or 'delivery' (cargo) -- see
  // migrations/20261213150000_get-my-dispatch-offer-v2.sql. Never joins
  // delivery_details, so recipient/courier details stay invisible here;
  // fetchAssignedDeliveryDetails() reads those separately, after acceptance.
  order_type: 'ride' | 'delivery';
  // Added by get_my_dispatch_offer_v3 (see
  // migrations/20261214162022_driver-delivery-lifecycle-dropoff-arrival.sql):
  // the order's own real route distance/duration (set at creation) and, for
  // a delivery, the customer's free-text package_note -- renamed
  // package_description here since it's not private (unlike recipient_name/
  // recipient_phone/pickup_comment/dropoff_comment/courier_tier, which this
  // function still never joins). null for a ride, or when not set.
  trip_distance_km: number | string | null;
  trip_duration_minutes: number | string | null;
  package_description: string | null;
}

/** Result codes returned by accept_dispatch_offer / decline_dispatch_offer. */
export type OfferResponseCode =
  | 'OK'
  | 'OFFER_EXPIRED'
  | 'ORDER_CANCELLED'
  | 'ORDER_UNAVAILABLE'
  | 'NOT_YOUR_OFFER'
  | 'NOT_ELIGIBLE'
  | 'INSUFFICIENT_CREDIT'
  | 'NOT_DRIVER';

/** Messages shown to the driver when accepting fails, per result code. */
export const OFFER_ERROR_MESSAGES: Record<Exclude<OfferResponseCode, 'OK'>, string> = {
  OFFER_EXPIRED: 'This request expired before it was accepted.',
  ORDER_CANCELLED: 'The customer cancelled this request.',
  ORDER_UNAVAILABLE: 'This request is no longer available.',
  NOT_YOUR_OFFER: 'This request is no longer available.',
  NOT_ELIGIBLE: "You can't accept rides right now. Make sure you're online and not on another trip.",
  INSUFFICIENT_CREDIT: 'Your service credit balance is below the minimum needed to accept rides.',
  NOT_DRIVER: 'Your driver account could not be found.',
};

/** Fallback when the request itself fails (network, server). */
export const OFFER_NETWORK_ERROR_MESSAGE = 'Could not reach 2Go. Check your connection and try again.';

/** The open offer for this driver, or null when there is none (or the request failed). */
export async function fetchCurrentOffer(): Promise<DispatchOfferPayload | null> {
  const fetchOffer = () => insforge.database.rpc('get_my_dispatch_offer_v3');

  let { data, error } = await fetchOffer();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await fetchOffer());
  }

  if (error || !Array.isArray(data) || data.length === 0) return null;
  return data[0] as DispatchOfferPayload;
}

// ---------------------------------------------------------------------------
// Offer change hints (realtime). The backend publishes 'offer_changed' on
// `driver_offer:<driver-id>` whenever one of this driver's offers is created
// or closed -- the payload is ids only, never order details. The listener
// just re-reads the offer through fetchCurrentOffer() (the same secured RPC
// the poll uses), so realtime only removes the wait for the next poll tick.
// Requires migrations/20261215140000_driver-offer-realtime-hint.sql; until
// that is applied the subscribe is rejected and polling carries on alone.
// ---------------------------------------------------------------------------
let offerHintListener: (() => void) | null = null;
let offerHintChannel: string | null = null;

/** Joins this driver's offer-hint channel. Returns an error message (never throws), or null on success or if already joined. */
export async function subscribeToOfferHints(driverId: string, onChange: () => void): Promise<string | null> {
  const channel = `driver_offer:${driverId}`;
  if (offerHintChannel === channel) return null;
  unsubscribeFromOfferHints();

  try {
    await insforge.realtime.connect();
    const response = await insforge.realtime.subscribe(channel);
    if (!response.ok) return response.error?.message ?? 'Could not subscribe to offer updates.';
  } catch (error) {
    return error instanceof Error ? error.message : 'Could not connect to realtime.';
  }

  offerHintChannel = channel;
  offerHintListener = () => onChange();
  insforge.realtime.on('offer_changed', offerHintListener);
  return null;
}

/** Leaves the offer-hint channel, if joined. */
export function unsubscribeFromOfferHints(): void {
  if (offerHintListener) insforge.realtime.off('offer_changed', offerHintListener);
  if (offerHintChannel) insforge.realtime.unsubscribe(offerHintChannel);
  offerHintListener = null;
  offerHintChannel = null;
}

/** True while the offer-hint channel is joined. */
export function isSubscribedToOfferHints(): boolean {
  return offerHintChannel !== null;
}

async function respondToOffer(
  rpcName: 'accept_dispatch_offer' | 'decline_dispatch_offer',
  offerId: string
): Promise<{ code: OfferResponseCode | null; errorMessage: string | null }> {
  const respond = () => insforge.database.rpc(rpcName, { p_offer_id: offerId });

  let { data, error } = await respond();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await respond());
  }

  if (error) return { code: null, errorMessage: error.message };
  return { code: data as OfferResponseCode, errorMessage: null };
}

/** Accepts an offer. The server re-checks the offer, the order, eligibility and service credits atomically. */
export function acceptOffer(offerId: string) {
  return respondToOffer('accept_dispatch_offer', offerId);
}

/** Declines an offer; the server immediately offers the order to the next driver. */
export function declineOffer(offerId: string) {
  return respondToOffer('decline_dispatch_offer', offerId);
}

/** Reasons a driver can give for cancelling an accepted ride (driver_cancellation_reasons() on the server). */
export type DriverCancellationReason =
  | 'customer_no_show'
  | 'customer_unreachable'
  | 'customer_asked_to_cancel'
  | 'pickup_unreachable'
  | 'vehicle_problem'
  | 'safety_concern'
  | 'emergency'
  | 'other';

/** Result codes returned by driver_cancel_order. */
export type DriverCancelCode =
  | 'OK'
  | 'ALREADY_CANCELLED'
  | 'INVALID_REASON'
  | 'NOT_DRIVER'
  | 'NOT_FOUND'
  | 'NOT_YOUR_ORDER'
  | 'TRIP_IN_PROGRESS'
  | 'ORDER_COMPLETED'
  | 'ORDER_CANCELLED'
  | 'ORDER_CLOSED';

/** Messages shown to the driver when a cancellation can't go through, per result code. */
export const DRIVER_CANCEL_ERROR_MESSAGES: Partial<Record<DriverCancelCode, string>> = {
  INVALID_REASON: 'Please choose a reason for cancelling.',
  NOT_DRIVER: 'Your driver account could not be found.',
  TRIP_IN_PROGRESS: "The trip has already started, so it can't be cancelled here.",
  ORDER_COMPLETED: 'This ride is already completed.',
};

/**
 * Cancels the accepted ride this driver is assigned to. The server checks the
 * caller is the assigned driver and the trip hasn't started, records the
 * reason, excludes this driver from the order and hands it to the next
 * driver, all in one transaction. Safe to retry after a lost response
 * (ALREADY_CANCELLED).
 */
export async function cancelAcceptedOrder(
  orderId: string,
  reason: DriverCancellationReason
): Promise<{ code: DriverCancelCode | null; errorMessage: string | null }> {
  const cancel = () => insforge.database.rpc('driver_cancel_order', { p_order_id: orderId, p_reason: reason });

  let { data, error } = await cancel();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await cancel());
  }

  if (error) return { code: null, errorMessage: error.message };
  return { code: data as DriverCancelCode, errorMessage: null };
}

export type AssignedOrderStatus = 'pending' | 'accepted' | 'in_progress' | 'completed' | 'cancelled' | 'expired';

/** Backend status and progress of the driver's assigned order (see fetchAssignedOrderStatus). */
export interface AssignedOrderState {
  status: AssignedOrderStatus | 'unassigned';
  cancelledBy: string | null;
  driverArrivedAt: string | null;
  tripStartedAt: string | null;
  dropoffArrivedAt: string | null;
}

/**
 * Status of an order as this driver sees it, or 'unassigned' when the driver
 * can no longer read it (it was handed to another driver). Also returns the
 * order's progress timestamps, so the app can catch up with steps the server
 * already recorded. null when the request itself failed, so callers never
 * end a trip on a network error.
 */
export async function fetchAssignedOrderStatus(orderId: string): Promise<AssignedOrderState | null> {
  const fetchStatus = () =>
    insforge.database
      .from('orders')
      .select('status, cancelled_by, driver_arrived_at, trip_started_at, dropoff_arrived_at')
      .eq('id', orderId)
      .maybeSingle<{
        status: AssignedOrderStatus;
        cancelled_by: string | null;
        driver_arrived_at: string | null;
        trip_started_at: string | null;
        dropoff_arrived_at: string | null;
      }>();

  let { data, error } = await fetchStatus();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await fetchStatus());
  }

  if (error) return null;
  if (!data) {
    return { status: 'unassigned', cancelledBy: null, driverArrivedAt: null, tripStartedAt: null, dropoffArrivedAt: null };
  }
  return {
    status: data.status,
    cancelledBy: data.cancelled_by,
    driverArrivedAt: data.driver_arrived_at,
    tripStartedAt: data.trip_started_at,
    dropoffArrivedAt: data.dropoff_arrived_at,
  };
}

interface OrderIdRow {
  id: string;
}

/**
 * Persists the driver's live position/heading to the order row and validates
 * the fix into the server-accumulated trip distance (called on a 5s interval
 * while an order is active). Goes through report_trip_telemetry() rather
 * than a raw table update: the server re-checks the fix (accuracy, minimum
 * move, speed cap) and accumulates it server-side, so the trip distance used
 * at completion survives an app restart and is never just whatever the
 * client's own counter says -- see migrations/20261210130000_trip-distance-persistence.sql.
 */
export async function reportTripTelemetry(
  orderId: string,
  latitude: number,
  longitude: number,
  accuracy: number | null,
  heading: number
): Promise<string | null> {
  const report = () =>
    insforge.database.rpc('report_trip_telemetry', {
      p_order_id: orderId,
      p_lat: latitude,
      p_lng: longitude,
      p_accuracy: accuracy,
      p_heading: heading,
    });

  let { error } = await report();

  // The access token minted at login can expire mid-trip -- refresh once and
  // retry rather than surfacing a stale-token error as a failure.
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ error } = await report());
  }

  return error ? error.message : null;
}

/**
 * Marks the driver arrived at pickup. Status stays 'accepted' -- the
 * customer app reads driver_arrived_at itself to show "driver waiting";
 * startOrderTrip() is what advances status to 'in_progress'.
 */
export async function markDriverArrived(
  orderId: string
): Promise<{ errorMessage: string | null }> {
  const update = () =>
    insforge.database
      .from('orders')
      .update({ driver_arrived_at: new Date().toISOString() })
      .eq('id', orderId)
      .eq('status', 'accepted')
      .select('id')
      .single<OrderIdRow>();

  let { data, error } = await update();

  // The access token minted at login can expire mid-trip -- refresh once and
  // retry rather than surfacing a stale-token error as a failure.
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await update());
  }

  if (error || !data) {
    return { errorMessage: error?.message ?? 'Could not record arrival.' };
  }
  return { errorMessage: null };
}

/** Advances an accepted order to 'in_progress' when the driver starts the trip. */
export async function startOrderTrip(
  orderId: string
): Promise<{ errorMessage: string | null }> {
  const update = () =>
    insforge.database
      .from('orders')
      .update({ status: 'in_progress', trip_started_at: new Date().toISOString() })
      .eq('id', orderId)
      .eq('status', 'accepted')
      .select('id')
      .single<OrderIdRow>();

  let { data, error } = await update();

  // The access token minted at login can expire mid-trip -- refresh once and
  // retry rather than surfacing a stale-token error as a failure.
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await update());
  }

  if (error || !data) {
    return { errorMessage: error?.message ?? 'Could not start the trip.' };
  }
  return { errorMessage: null };
}

/**
 * Marks the driver arrived at drop-off. Status stays 'in_progress' -- a new
 * driver action distinct from completeOrderTrip() (see
 * migrations/20261214162022_driver-delivery-lifecycle-dropoff-arrival.sql,
 * which adds dropoff_arrived_at and permits it under guard_order_changes()'s
 * in_progress -> in_progress branch, the same transition telemetry already
 * uses -- no new orders.status value). Mirrors markDriverArrived() exactly.
 */
export async function markDriverArrivedDropoff(
  orderId: string
): Promise<{ errorMessage: string | null }> {
  const update = () =>
    insforge.database
      .from('orders')
      .update({ dropoff_arrived_at: new Date().toISOString() })
      .eq('id', orderId)
      .eq('status', 'in_progress')
      .select('id')
      .single<OrderIdRow>();

  let { data, error } = await update();

  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await update());
  }

  if (error || !data) {
    return { errorMessage: error?.message ?? 'Could not record drop-off arrival.' };
  }
  return { errorMessage: null };
}

export interface CompletedOrderTotals {
  fareAmount: number;
  serviceFeeAmount: number;
  /** Equals fareAmount: the driver's trip earnings, same as the passenger's fare. The service fee is charged separately against service credits, never subtracted here. */
  earnings: number;
  /**
   * The distance guard_order_changes() actually stamped onto
   * actual_distance_km -- the server-accumulated telemetry total whenever
   * any was recorded this trip, not necessarily the distanceKm this call
   * sent. Use this for anything shown to the driver (trip summary/receipt),
   * so a restart mid-trip never leaves the summary showing less than what
   * was actually driven and charged.
   */
  distanceKm: number;
}

/**
 * Completes an in-progress order by reporting trip facts -- the app no
 * longer calculates or sends a fare. The server (handle_order_completion(),
 * see migrations/20260726060000_server-side-fare-at-trip-completion.sql)
 * derives duration from its own trip_started_at/completed_at, computes the
 * final fare via calculate_fare_breakdown(), and stamps fare_amount,
 * service_fee_amount, and driver_earnings before this call's .select() reads
 * them back. completedAt is sent for completeness but the trigger always
 * overwrites completed_at with its own now() -- it has no effect on the
 * computed fare. actualDistanceKm is this app's own GPS-tracked total, sent
 * as a fallback only: guard_order_changes() (see
 * migrations/20261210130000_trip-distance-persistence.sql) overwrites it
 * with the server-accumulated telemetry total whenever any was recorded,
 * which this call reads back in distanceKm.
 */
export async function completeOrderTrip(
  orderId: string,
  actualDistanceKm: number,
  actualWaitingMinutes: number,
  completedAt: string
): Promise<{
  totals: CompletedOrderTotals | null;
  errorMessage: string | null;
}> {
  const update = () =>
    insforge.database
      .from('orders')
      .update({
        status: 'completed',
        actual_distance_km: actualDistanceKm,
        actual_waiting_minutes: actualWaitingMinutes,
        completed_at: completedAt,
      })
      .eq('id', orderId)
      .eq('status', 'in_progress')
      .select('fare_amount, service_fee_amount, driver_earnings, actual_distance_km')
      .single<{
        fare_amount: number | string;
        service_fee_amount: number | string | null;
        driver_earnings: number | string | null;
        actual_distance_km: number | string | null;
      }>();

  let { data, error } = await update();

  // The access token minted at login can expire mid-trip -- refresh once and
  // retry rather than surfacing a stale-token error as a failure.
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await update());
  }

  if (error || !data) {
    return {
      totals: null,
      errorMessage: error?.message ?? 'Could not complete the trip. Please try again.',
    };
  }

  const fare = Number(data.fare_amount) || 0;
  const serviceFee = Number(data.service_fee_amount) || 0;
  const earnings = Number(data.driver_earnings) || 0;
  const distanceKm = Number(data.actual_distance_km) || 0;
  return {
    totals: { fareAmount: fare, serviceFeeAmount: serviceFee, earnings, distanceKm },
    errorMessage: null,
  };
}

interface OrderCustomerRow {
  customer_id: string;
  first_name: string | null;
  last_name: string | null;
  rating: number | string | null;
}

/** Name/rating/id of the customer on an order the driver has just accepted. */
export async function fetchOrderCustomer(
  orderId: string
): Promise<{ id: string; name: string; rating: number } | null> {
  const { data, error } = await insforge.database
    .from('orders')
    .select('customer_id, customers(first_name, last_name, rating)')
    .eq('id', orderId)
    .single<{ customer_id: string; customers: OrderCustomerRow | null }>();

  if (error || !data?.customers) return null;

  const { first_name, last_name, rating } = data.customers;
  return {
    id: data.customer_id,
    name: `${first_name ?? ''} ${last_name ?? ''}`.trim() || 'Customer',
    rating: Number(rating) || 0,
  };
}

interface DeliveryDetailsRow {
  recipient_name: string | null;
  recipient_phone: string | null;
  package_note: string | null;
  pickup_comment: string | null;
  dropoff_comment: string | null;
  courier_tier: string | null;
}

/** Recipient/courier details for a delivery order the driver is assigned to. */
export interface AssignedDeliveryDetails {
  recipientName: string | null;
  recipientPhone: string | null;
  packageNote: string | null;
  pickupComment: string | null;
  dropoffComment: string | null;
  courierTier: string | null;
}

/**
 * Recipient name/phone and courier instructions for a delivery order this
 * driver is assigned to. Call only after acceptOffer() succeeds -- RLS
 * (drivers_select_assigned_delivery_details, see
 * migrations/20261213120000_delivery-order-type-and-details.sql) only lets
 * this driver read the row once orders.driver_id is actually theirs, so an
 * unassigned or not-yet-accepted driver gets no row back, not an error.
 * Returns null on a request failure or when the row doesn't exist (not a
 * delivery order, or not yet assigned) -- callers should not treat either as
 * a reason to fail the accept flow itself.
 */
export async function fetchAssignedDeliveryDetails(orderId: string): Promise<AssignedDeliveryDetails | null> {
  const fetchDetails = () =>
    insforge.database
      .from('delivery_details')
      .select('recipient_name, recipient_phone, package_note, pickup_comment, dropoff_comment, courier_tier')
      .eq('order_id', orderId)
      .maybeSingle<DeliveryDetailsRow>();

  let { data, error } = await fetchDetails();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await fetchDetails());
  }

  if (error || !data) return null;
  return {
    recipientName: data.recipient_name,
    recipientPhone: data.recipient_phone,
    packageNote: data.package_note,
    pickupComment: data.pickup_comment,
    dropoffComment: data.dropoff_comment,
    courierTier: data.courier_tier,
  };
}

/** One of the driver's own orders as read back for recovery (fetchMyActiveTrip only returns accepted / in progress). */
export interface DriverActiveTripRow {
  id: string;
  status: AssignedOrderStatus;
  pickup_address: string | null;
  pickup_lat: number | null;
  pickup_lng: number | null;
  dropoff_address: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  fare_amount: number | string | null;
  accepted_at: string | null;
  driver_arrived_at: string | null;
  trip_started_at: string | null;
  // Set once the driver confirms arrival at drop-off (in_progress ->
  // in_progress, see markDriverArrivedDropoff()); read back here so a
  // restarted app resumes at the right step instead of re-asking.
  dropoff_arrived_at: string | null;
  customer_id: string;
  customers: { first_name: string | null; last_name: string | null; rating: number | string | null } | null;
  order_type: 'ride' | 'delivery';
  // Server-accumulated distance/checkpoint (see
  // migrations/20261210130000_trip-distance-persistence.sql), read back so
  // restoreActiveTrip() can seed the app's local counter after a restart.
  telemetry_distance_km: number | string | null;
  last_telemetry_lat: number | null;
  last_telemetry_lng: number | null;
  last_telemetry_accuracy_m: number | null;
  last_telemetry_at: string | null;
}

/**
 * Reads back the trip this driver is assigned to, if any, so a restarted or
 * crashed app can resume it. RLS limits the rows to the driver's own orders.
 * `trip` is null when there is none; `errorMessage` is set on a failed
 * request (the caller should try again later, never assume "no trip").
 */
const DRIVER_TRIP_COLUMNS =
  'id, status, pickup_address, pickup_lat, pickup_lng, dropoff_address, dropoff_lat, dropoff_lng, fare_amount, accepted_at, driver_arrived_at, trip_started_at, dropoff_arrived_at, customer_id, customers(first_name, last_name, rating), order_type, telemetry_distance_km, last_telemetry_lat, last_telemetry_lng, last_telemetry_accuracy_m, last_telemetry_at';

/**
 * Reads ONE order this driver recorded locally, in any status -- the
 * targeted verification for local trip recovery. `trip` null with no error
 * means the order is not (or no longer) assigned to this driver (RLS hides
 * other drivers' orders); `errorMessage` is set on a failed request, which
 * the caller must never read as "not assigned".
 */
export async function fetchMyTripById(
  driverId: string,
  orderId: string
): Promise<{ trip: DriverActiveTripRow | null; errorMessage: string | null }> {
  const fetchTrip = () =>
    insforge.database
      .from('orders')
      .select(DRIVER_TRIP_COLUMNS)
      .eq('id', orderId)
      .eq('driver_id', driverId)
      .maybeSingle<DriverActiveTripRow>();

  let { data, error } = await fetchTrip();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await fetchTrip());
  }

  if (error) return { trip: null, errorMessage: error.message };
  return { trip: data ?? null, errorMessage: null };
}

export async function fetchMyActiveTrip(
  driverId: string
): Promise<{ trip: DriverActiveTripRow | null; errorMessage: string | null }> {
  const fetchTrip = () =>
    insforge.database
      .from('orders')
      .select(DRIVER_TRIP_COLUMNS)
      .eq('driver_id', driverId)
      .in('status', ['accepted', 'in_progress'])
      .order('accepted_at', { ascending: false })
      .limit(1)
      .maybeSingle<DriverActiveTripRow>();

  let { data, error } = await fetchTrip();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await fetchTrip());
  }

  if (error) return { trip: null, errorMessage: error.message };
  return { trip: data ?? null, errorMessage: null };
}
