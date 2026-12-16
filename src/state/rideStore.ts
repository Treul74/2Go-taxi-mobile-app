import { getHex9 } from '@/core/spatialEngine';
import { vehicleIcons } from '@/constants/vehicleIcons';
import { getActiveFareSurcharge } from '@/lib/fareSurcharge';
import { isValidCoordinate } from '@/lib/distance';
import { getDistanceMatrix } from '@/lib/google/mapsApi';
import { perfLag, perfMark, perfStart } from '@/lib/perfTrace';
import { generateUuidV4 } from '@/lib/uuid';
import { isTransientFailureMessage } from '@/lib/withRetry';
import {
  cancelOrder,
  createOrder,
  fetchCustomerOrderHistory,
  RIDE_HISTORY_PAGE_SIZE,
  fetchOrderDriver,
  fetchActiveCustomerOrder,
  fetchCustomerOrderById,
  fetchOrderUpdate,
  isSubscribedToOrder,
  resolveCustomerId,
  subscribeToOrderUpdates,
  unsubscribeFromOrder,
  type ActiveCustomerOrder,
  type OrderUpdatePayload,
} from '@/features/customer/services/orders';
import {
  customerRecoveryScope,
  isRecoveryDeviceChecked,
  isTerminalBackendStatus,
  markRecoveryDeviceChecked,
  noteRecoveryWrite,
  toRecoveryStatus,
  tripRecovery,
} from '@/services/tripRecovery';
import { createBackoffRetry } from '@/lib/backoffRetry';
import { submitRating } from '@/services/ratings';
import { isWithinServiceArea } from '@/features/customer/services/serviceAreas';
import { fetchActiveVehicleClasses, type VehicleClassRow } from '@/features/customer/services/vehicleClasses';
import { useAuthStore } from '@/state/authStore';
import type {
  ActiveTrip,
  Location,
  PaymentMethod,
  RideMode,
  RideStatus,
  VehicleType
} from '@/types';
import type { CancellationReason, RideHistoryItem, VehicleOption } from '@/features/customer/types';
import { router } from 'expo-router';
import { AppState, type NativeEventSubscription } from 'react-native';
import { create } from 'zustand';

/** How long after driver acceptance the customer is still allowed to cancel. */
export const CANCELLATION_WINDOW_MS = 60_000;

export type BookingRecoveryState = 'idle' | 'verifying' | 'reconnecting';

// Re-checks a recorded Taxi booking the backend couldn't confirm (5 s
// doubling to 60 s). A plain retry, never a poll: it stops at the first
// answer.
const taxiRecoveryRetry = createBackoffRetry(() => {
  const customerId = lastRestoreCustomerId;
  if (customerId) void useRideStore.getState().restoreActiveRide(customerId, { fromResume: true });
});

/**
 * Dispatch events the customer is told about:
 *  - driver_cancelled: the assigned driver cancelled; 2Go is finding another
 *  - new_driver: a replacement driver accepted
 *  - no_drivers: the search ended without a driver
 *  - ride_cancelled: the ride was cancelled by 2Go (not by the customer)
 *  - request_failed: the order could not be created (nothing was booked)
 *  - invalid_location: pickup or destination has no usable coordinates (nothing was booked)
 */
export type DispatchNotice =
  | 'driver_cancelled'
  | 'new_driver'
  | 'no_drivers'
  | 'ride_cancelled'
  | 'request_failed'
  | 'invalid_location';

// Polling fallback for the order's realtime channel: a missed or late
// 'order_updated' event (socket drop, app resumed) must never leave the
// customer stuck on the matching or trip screen. Realtime stays the primary
// path: a tick is skipped while events are still arriving (during a trip the
// driver's telemetry pushes one every ~5s), so the poll only does work when
// the channel has gone quiet. Runs only in the foreground, with an immediate
// fetch on resume.
const ORDER_POLL_MS = 5000;
/** Matching: skip the poll if a realtime event arrived this recently. */
const MATCHING_REALTIME_FRESH_MS = 5000;
/** Active ride: telemetry events normally arrive every ~5s, so 10s of silence means the channel is stale. */
const ACTIVE_REALTIME_FRESH_MS = 10000;
/** Cap on the booking-time Distance Matrix call when a route estimate can stand in for it. */
const DISTANCE_MATRIX_TIMEOUT_MS = 4000;
let orderPollInterval: ReturnType<typeof setInterval> | null = null;
let orderPollAppStateSub: NativeEventSubscription | null = null;
let isPollingOrder = false;
let lastRealtimeEventAt = 0;
/** While the order channel is not joined, the poll loop retries the subscribe at most this often. */
const REALTIME_RETRY_MS = 15000;
let lastSubscribeAttemptAt = 0;
let isSubscribingOrder = false;
// Guards restoreActiveRide() against overlapping calls (e.g. a remount).
let isRestoringRide = false;
// The customer this app session has already run the one-shot startup
// restoration check for. CustomerHome calls restoreActiveRide() on every
// mount (Discover <-> Home navigation remounts it often), but once this
// matches the calling customerId, a plain (non-resume) call is a no-op --
// the order poll/realtime subscription (once an order is found) keeps state
// current from there on its own. Reset on logout/resetRide() so a fresh
// login (same or different customer) gets a fresh check.
let restoredForCustomerId: string | null = null;
// The most recent customerId any restoreActiveRide() call was made with,
// read by the resume watcher below so it can re-check on a genuine
// foreground resume without depending on any screen being mounted.
let lastRestoreCustomerId: string | null = null;
let restoreResumeSub: NativeEventSubscription | null = null;

/**
 * The single owner of "did the app just come back from the background, and
 * if so, should we re-verify active-order state". Created once, lazily, the
 * first time restoreActiveRide() is ever called -- not tied to CustomerHome's
 * mount lifecycle, so it keeps working across any number of Home
 * mounts/unmounts and never creates a second subscription. Only acts when
 * nothing is currently being tracked locally (orderId null, status idle) --
 * an already-tracked order already has its own AppState-aware resume logic
 * in startOrderPolling() above, so the two never overlap.
 */
function ensureRestoreResumeWatch() {
  if (restoreResumeSub) return;
  restoreResumeSub = AppState.addEventListener('change', (next) => {
    if (next !== 'active') return;
    const customerId = lastRestoreCustomerId;
    if (!customerId) return;
    const state = useRideStore.getState();
    if (state.orderId || state.status !== 'idle') return;
    void state.restoreActiveRide(customerId, { fromResume: true });
  });
}

// Service-area results are cached per H3 res-9 cell (~170m): GPS drift inside
// one cell never re-asks the server, and concurrent checks for the same cell
// share one request. Kept short because admins can edit service areas; the
// order_area_validation_trigger stays the real gate either way.
const SERVICE_AREA_CACHE_MS = 10 * 60 * 1000;
const serviceAreaCache = new Map<string, { available: boolean; at: number }>();
const serviceAreaInFlight = new Map<string, Promise<boolean>>();

// vehicle_classes_public is admin-configured catalog data, not per-ride
// state -- it changes rarely (a dispatcher editing rates/categories), so a
// mount-driven re-fetch on every Home visit is pure overhead. Cached the
// same shape as serviceAreaCache above: one cached result plus one shared
// in-flight promise so concurrent callers (e.g. Home and a second screen
// mounting at once) never trigger two identical requests. The 10 min TTL
// mirrors SERVICE_AREA_CACHE_MS above; server-side fare calculation
// (order_creation_fare_trigger / calculate_fare_breakdown()) is always the
// authoritative price regardless of how stale this preview cache is -- see
// calculateVehicleFares()'s own comment.
const VEHICLE_CLASSES_CACHE_MS = 10 * 60 * 1000;
let vehicleClassesCache: { rows: VehicleClassRow[]; at: number } | null = null;
let vehicleClassesInFlight: Promise<{ rows: VehicleClassRow[]; errorMessage: string | null }> | null = null;

// rideHistory (the store field itself) IS the cache here -- there's no
// separate row snapshot to keep, unlike vehicleClassesCache above, just a
// "how recently was it actually fetched" clock. DiscoverScreen mounts (via
// Discover <-> Home navigation) and ActivityScreen's useFocusEffect both
// call fetchRideHistory() far more often than the underlying data can
// possibly change -- a completed/cancelled ride is the only thing that ever
// changes it, and both completeRide() and cancelRide() already update
// rideHistory locally and invalidate this clock themselves (see below), so
// this TTL only has to cover "nothing happened, don't re-ask the server".
const RIDE_HISTORY_CACHE_MS = 60 * 1000;
let rideHistoryFetchedAt = 0;
let rideHistoryInFlight: Promise<void> | null = null;
let rideHistoryResumeSub: NativeEventSubscription | null = null;

/** Single, lazily-created owner of "reconcile ride history on a genuine foreground resume" -- created once on the first fetchRideHistory() call, not tied to any screen's mount lifecycle. The resume call is a plain (non-forced) fetch, so it only reaches the network when the TTL has actually expired while backgrounded. */
function ensureRideHistoryResumeWatch() {
  if (rideHistoryResumeSub) return;
  rideHistoryResumeSub = AppState.addEventListener('change', (next) => {
    if (next === 'active') void useRideStore.getState().fetchRideHistory();
  });
}

function clearOrderPollInterval() {
  if (orderPollInterval) {
    clearInterval(orderPollInterval);
    orderPollInterval = null;
  }
}

function stopOrderPolling() {
  clearOrderPollInterval();
  orderPollAppStateSub?.remove();
  orderPollAppStateSub = null;
}

/** Realtime 'order_updated' handler for the watched order: records the event for the poll watchdog, then applies it. */
function handleRealtimeOrderUpdate(update: OrderUpdatePayload) {
  lastRealtimeEventAt = Date.now();
  useRideStore.getState().applyOrderUpdate(update);
}

/**
 * Joins the order's realtime channel. A failure is not fatal -- the polling
 * fallback keeps the booking current and retries this (see startOrderPolling)
 * until the channel can be joined. Drops the channel again if the booking
 * moved on to another order (or was cancelled) while the join was in flight.
 */
async function attachOrderRealtime(orderId: string, isRetry = false) {
  if (isSubscribingOrder || isSubscribedToOrder(orderId)) return;
  isSubscribingOrder = true;
  lastSubscribeAttemptAt = Date.now();
  try {
    const subscribeError = await subscribeToOrderUpdates(orderId, handleRealtimeOrderUpdate);
    if (subscribeError) {
      if (__DEV__) console.warn('[rideStore] Order realtime unavailable, polling instead:', subscribeError);
      return;
    }
    if (useRideStore.getState().orderId !== orderId) {
      unsubscribeFromOrder(orderId);
      return;
    }
    // A retry that just re-joined (the first booking-time join is followed by
    // its own read in requestRide): catch up on what was missed meanwhile.
    if (isRetry) void fetchAndApplyOrder(orderId);
  } finally {
    isSubscribingOrder = false;
  }
}

/** One read of the order row through the normal update path; never overlaps another read. */
async function fetchAndApplyOrder(orderId: string) {
  if (isPollingOrder) return;
  isPollingOrder = true;
  try {
    const update = await fetchOrderUpdate(orderId);
    const store = useRideStore.getState();
    if (update && store.orderId === orderId) store.applyOrderUpdate(update);
  } finally {
    isPollingOrder = false;
  }
}

function startOrderPolling(orderId: string) {
  stopOrderPolling();
  lastRealtimeEventAt = 0;

  const poll = () => fetchAndApplyOrder(orderId);

  const tick = () => {
    // Channel not joined (subscribe was rejected or failed): retry it here,
    // inside the one existing poll loop, rather than in a second timer.
    if (!isSubscribedToOrder(orderId) && Date.now() - lastSubscribeAttemptAt >= REALTIME_RETRY_MS) {
      void attachOrderRealtime(orderId, true);
    }
    const freshMs =
      useRideStore.getState().status === 'active' ? ACTIVE_REALTIME_FRESH_MS : MATCHING_REALTIME_FRESH_MS;
    if (Date.now() - lastRealtimeEventAt < freshMs) return;
    void poll();
  };

  const begin = () => {
    clearOrderPollInterval();
    orderPollInterval = setInterval(tick, ORDER_POLL_MS);
  };

  if (AppState.currentState === 'active') begin();
  orderPollAppStateSub = AppState.addEventListener('change', (next) => {
    if (next === 'active') {
      // Events may have been missed while backgrounded: always fetch once.
      void poll();
      begin();
    } else {
      clearOrderPollInterval();
    }
  });
}

/** Leaves the order's realtime channel and stops its polling fallback. */
function stopWatchingOrder(orderId: string) {
  stopOrderPolling();
  unsubscribeFromOrder(orderId);
}

// ---------------------------------------------------------------------------
// Local trip recovery (src/lib/tripRecovery.ts). The record only says which
// Taxi order this device is handling; the order row itself is always re-read
// before anything is resumed, cleared or cancelled because of it.
// ---------------------------------------------------------------------------

/** Last status written for the tracked order -- telemetry re-sends the same status every few seconds. */
let lastRecordedTaxiStatus: { orderId: string; status: string } | null = null;

/** Mirrors a backend status of the tracked order into its record: a terminal status clears it, anything else updates it on change. */
function recordTaxiStatus(update: OrderUpdatePayload) {
  const scope = customerRecoveryScope('taxi');
  const status = toRecoveryStatus(update.status);
  if (!scope || !status) return;
  if (lastRecordedTaxiStatus?.orderId === update.id && lastRecordedTaxiStatus.status === status) return;
  lastRecordedTaxiStatus = { orderId: update.id, status };
  const write = isTerminalBackendStatus(status)
    ? tripRecovery.clearVerified(scope, { orderId: update.id }, status)
    : tripRecovery.update(
        scope,
        { orderId: update.id },
        { backendStatus: status, backendUpdatedAt: update.updated_at, verified: true }
      );
  void write.then((result) => noteRecoveryWrite(`taxi ${status}`, result));
}

/**
 * Cancels a Taxi order and settles its record from the backend's answer.
 * The record is marked 'cancelling' first, so a crash mid-request finishes
 * the cancellation on the next recovery check instead of resuming the ride.
 * Cleared once the order is confirmed closed; back to 'active' if the
 * backend refused (the order goes on); left 'cancelling' if there was no
 * answer. Resolves true once the order is confirmed closed.
 */
async function cancelTrackedOrder(orderId: string, reason?: CancellationReason): Promise<boolean> {
  const scope = customerRecoveryScope('taxi');
  if (scope) noteRecoveryWrite('taxi cancelling', await tripRecovery.update(scope, { orderId }, { localState: 'cancelling' }));

  const { code, errorMessage } = await cancelOrder(orderId, reason);
  if (errorMessage) console.error('Failed to cancel order:', errorMessage);
  const cancelled = code === 'OK' || code === 'ALREADY_CANCELLED';
  if (!scope) return cancelled;
  if (cancelled) {
    noteRecoveryWrite('taxi cancelled', await tripRecovery.clearVerified(scope, { orderId }, 'cancelled'));
    return true;
  }

  // Refused, or no answer: the order row says what actually happened.
  const { order, errorMessage: readError } = await fetchCustomerOrderById(orderId);
  if (readError) return false;
  const status = order ? toRecoveryStatus(order.status) : null;
  if (!order || isTerminalBackendStatus(status)) {
    noteRecoveryWrite('taxi closed', await tripRecovery.clearVerified(scope, { orderId }, status ?? 'not_assigned'));
    return true;
  }
  if (code !== null && status) {
    noteRecoveryWrite(
      'taxi cancel refused',
      await tripRecovery.update(
        scope,
        { orderId },
        { localState: 'active', backendStatus: status, backendUpdatedAt: order.updated_at, verified: true }
      )
    );
  }
  return false;
}

type TaxiRecordCheck =
  /** No record, or the backend confirmed its order is finished (record cleared). */
  | { kind: 'none' }
  /** The backend couldn't be reached; the record is kept for the next check. */
  | { kind: 'unverified' }
  /** The recorded order is still open on the backend (re-read just now). */
  | { kind: 'open'; order: ActiveCustomerOrder };

/** Verifies this device's Taxi recovery record, if any, against the backend. */
async function reconcileTaxiRecord(customerId: string): Promise<TaxiRecordCheck> {
  const scope = customerRecoveryScope('taxi');
  if (!scope) return { kind: 'none' };
  const record = await tripRecovery.get(scope);
  if (!record) return { kind: 'none' };

  if (!record.orderId) {
    // A create request whose answer never arrived may still have created
    // the order. Taxi orders carry no idempotency key (the backend has no
    // support for one), so the customer's open ride order is the only way
    // to tell -- and any open ride order is resumed rather than duplicated.
    const intentKey = record.idempotencyKey ?? undefined;
    const { order, errorMessage } = await fetchActiveCustomerOrder(customerId, 'ride');
    if (errorMessage) return { kind: 'unverified' };
    if (!order) {
      noteRecoveryWrite('taxi intent dropped', await tripRecovery.discardIntent(scope, { idempotencyKey: intentKey, orderId: null }));
      return { kind: 'none' };
    }
    noteRecoveryWrite(
      'taxi intent adopted',
      await tripRecovery.update(
        scope,
        { idempotencyKey: intentKey, orderId: null },
        {
          orderId: order.id,
          localState: 'active',
          backendStatus: toRecoveryStatus(order.status) ?? undefined,
          backendUpdatedAt: order.updated_at,
          verified: true,
        }
      )
    );
    return { kind: 'open', order };
  }

  const { order, errorMessage } = await fetchCustomerOrderById(record.orderId);
  if (errorMessage) return { kind: 'unverified' };
  const status = order ? toRecoveryStatus(order.status) : null;
  if (order && !status) return { kind: 'unverified' };
  if (!order || isTerminalBackendStatus(status)) {
    noteRecoveryWrite('taxi finished', await tripRecovery.clearVerified(scope, { orderId: record.orderId }, status ?? 'not_assigned'));
    return { kind: 'none' };
  }

  if (record.localState === 'cancelling') {
    // The customer asked to cancel before the app closed: finish that
    // rather than bring the ride back.
    if (await cancelTrackedOrder(order.id)) return { kind: 'none' };
    const after = await tripRecovery.get(scope);
    return after?.localState === 'active' ? { kind: 'open', order } : { kind: 'unverified' };
  }

  // Past its search window: the server is about to expire it (same rule as
  // fetchActiveCustomerOrder). Not resumed; the record stays until a
  // terminal status is actually confirmed.
  if (status === 'pending' && order.expires_at && Date.parse(order.expires_at) <= Date.now()) {
    return { kind: 'none' };
  }

  noteRecoveryWrite(
    'taxi verified',
    await tripRecovery.update(
      scope,
      { orderId: order.id },
      { backendStatus: status ?? undefined, backendUpdatedAt: order.updated_at, verified: true }
    )
  );
  return { kind: 'open', order };
}

/** Puts an open Taxi order (just read from the backend) back on screen and resumes watching it. */
async function resumeTaxiOrder(order: ActiveCustomerOrder): Promise<boolean> {
  const state = useRideStore.getState();
  useRideStore.setState({
    pickup: {
      latitude: order.pickup_lat ?? 0,
      longitude: order.pickup_lng ?? 0,
      address: order.pickup_address ?? '',
    },
    destination: {
      latitude: order.dropoff_lat ?? 0,
      longitude: order.dropoff_lng ?? 0,
      address: order.dropoff_address ?? '',
    },
    selectedVehicle: order.vehicle_type ?? state.selectedVehicle,
    paymentMethod: order.payment_method === 'cash' ? 'cash' : state.paymentMethod,
    orderId: order.id,
    orderFare: order.fare_amount != null ? Number(order.fare_amount) : null,
    status: 'matching',
    activeTrip: null,
    dispatchNotice: null,
  });

  // A failed subscribe is not fatal here: the polling fallback below keeps
  // the screen current and retries the subscribe until it succeeds.
  await attachOrderRealtime(order.id);
  if (useRideStore.getState().orderId !== order.id) return false;
  startOrderPolling(order.id);

  // Replay the current row through the normal update path: 'accepted'
  // builds the trip (and opens the trip screen), 'in_progress' then moves it
  // on; a re-dispatched 'pending' order shows the driver-cancelled notice.
  const { applyOrderUpdate } = useRideStore.getState();
  if (order.status === 'accepted' || order.status === 'in_progress') {
    applyOrderUpdate({ ...order, status: 'accepted' });
    if (order.status === 'in_progress') applyOrderUpdate(order);
  } else {
    applyOrderUpdate(order);
  }
  return true;
}

/** Pulls the driver's latest telemetry fix off an order update, falling back to whatever the trip already had. */
function mergeDriverTelemetry(
  update: OrderUpdatePayload,
  existing?: Pick<ActiveTrip, 'driverLocation' | 'driverHeading'>
): Pick<ActiveTrip, 'driverLocation' | 'driverHeading'> {
  return {
    driverLocation:
      update.driver_current_lat != null && update.driver_current_lng != null
        ? { latitude: update.driver_current_lat, longitude: update.driver_current_lng }
        : existing?.driverLocation ?? null,
    driverHeading: update.driver_heading ?? existing?.driverHeading ?? 0,
  };
}

interface RideState {
  // Ride planning
  mode: RideMode;
  selectedVehicle: VehicleType;
  status: RideStatus;
  paymentMethod: PaymentMethod;

  // Locations
  pickup: Location | null;
  destination: Location | null;
  isPickupManual: boolean;

  // Service-area availability of the current `pickup` (Checkpoint 2 — the
  // real gate). null = not yet checked for the current pickup.
  pickupServiceAreaAvailable: boolean | null;

  // H3 Spatial Indexing
  customerHex9: string | null; // Current customer location hex

  // Route
  routeCoordinates: Array<{ latitude: number; longitude: number }>;
  routeDistance: string | null;
  routeDuration: string | null;
  routeDistanceKm: number | null;
  routeDurationMinutes: number | null;

  // Backend order for the current booking (orders table row + realtime channel)
  orderId: string | null;
  orderFare: number | null;

  // Ride options
  scheduledFor: Date | null;
  bookingFor: { name: string; phone: string } | null;
  driverInstructions: string;

  // Active trip
  activeTrip: ActiveTrip | null;

  // Final fare popup shown right after a trip completes, before the rating
  // screen. Set by applyOrderUpdate's 'completed' case instead of navigating
  // straight to rating; dismissFareReceipt() clears it and navigates.
  fareReceipt: { rideId: string; fare: number; paymentMethod: PaymentMethod } | null;

  // Latest dispatch event to tell the customer about (see DispatchNotice).
  // Cleared by clearDispatchNotice() once the screen has shown it.
  dispatchNotice: DispatchNotice | null;

  // History
  rideHistory: RideHistoryItem[];
  isLoadingHistory: boolean;
  isLoadingMoreHistory: boolean;
  /** True while the last page fetched was full, i.e. older rides may exist. */
  historyHasMore: boolean;

  // Vehicle options with pricing, fetched from vehicle_classes_public
  vehicleOptions: VehicleOption[];
  // Live per-vehicle rates backing calculateVehicleFares(), keyed by
  // vehicle_type -- populated by fetchVehicleOptions().
  vehicleRates: Partial<Record<VehicleType, VehicleRateConfig>>;
  isFareCalculating: boolean;
  // The pickup+destination buildFareRouteKey() was computed for on the most
  // recent calculateVehicleFares() call that actually finished and applied
  // its result to vehicleOptions (never a superseded/stale one -- see that
  // function's own comment). null until the first successful calculation.
  // A consumer must compare this to buildFareRouteKey(pickup, destination)
  // of its OWN current pickup/destination before trusting any
  // vehicleOptions[].estimatedFare/eta as "for the route on screen right
  // now" -- this is what lets a screen tell a real, current-route estimate
  // apart from a stale one left over from a route that has since changed,
  // without any timing assumption.
  fareEstimateRouteKey: string | null;

  // Actions
  setMode: (mode: RideMode) => void;
  setVehicle: (vehicle: VehicleType) => void;
  setStatus: (status: RideStatus) => void;
  setPaymentMethod: (method: PaymentMethod) => void;
  setPickup: (location: Location | null, manual?: boolean) => void;
  /** `fresh` skips the per-cell cache (still shares an in-flight request). */
  checkServiceAreaAvailable: (lat: number, lng: number, options?: { fresh?: boolean }) => Promise<boolean>;
  setDestination: (location: Location | null) => void;
  setRouteData: (
    coords: Array<{ latitude: number; longitude: number }>,
    distance: string,
    duration: string,
    distanceMeters: number,
    durationSeconds: number
  ) => void;
  clearRoute: () => void;
  setScheduledFor: (date: Date | null) => void;
  setBookingFor: (booking: { name: string; phone: string } | null) => void;
  setDriverInstructions: (instructions: string) => void;
  setActiveTrip: (trip: ActiveTrip | null) => void;
  dismissFareReceipt: () => void;
  clearDispatchNotice: () => void;

  // Complex actions
  /** `force` bypasses the cache (still shares an in-flight request) -- use for an explicit pull-to-refresh, never for a routine mount. */
  fetchVehicleOptions: (options?: { force?: boolean }) => Promise<void>;
  calculateVehicleFares: () => Promise<void>;
  requestRide: () => Promise<void>;
  /** Re-reads the booking now (e.g. when its screen comes back into view). No-op without an order; never overlaps the poll. */
  refreshOrder: () => void;
  applyOrderUpdate: (update: OrderUpdatePayload) => void;
  /**
   * Resumes the customer's open order after an app restart or crash: re-attaches
   * the realtime channel and polling, and reopens the matching or trip screen.
   * Returns true when an order was restored. No-op while a booking is already
   * in progress locally. A plain call is also a one-shot no-op per customerId
   * per app session once it has already run (see restoredForCustomerId) --
   * pass `fromResume: true` (used internally by the background->foreground
   * watcher) to bypass that and re-verify.
   */
  restoreActiveRide: (customerId: string, options?: { fromResume?: boolean }) => Promise<boolean>;
  /**
   * Local booking recovery progress: 'verifying' while the one check of a
   * recorded Taxi booking runs, 'reconnecting' when the backend couldn't be
   * reached (the record is kept and re-checked with backoff), else 'idle'.
   */
  bookingRecoveryState: BookingRecoveryState;
  /** Re-runs a failed booking recovery check now ("Try again"). */
  retryBookingRecovery: () => void;
  cancelRide: (reason?: CancellationReason, note?: string) => void;
  completeRide: (update?: OrderUpdatePayload) => void;
  rateRide: (rideId: string, rating: number, comment?: string) => Promise<void>;
  /** `force` bypasses the cache (still shares an in-flight request) -- use for an explicit pull-to-refresh or a just-completed ride's backfill, never for a routine mount/focus. */
  fetchRideHistory: (options?: { force?: boolean }) => Promise<void>;
  loadMoreRideHistory: () => Promise<void>;
  resetRide: () => void;
}

// Live per-vehicle rates from vehicle_classes_public, keyed by vehicle_type.
// Kept separately from VehicleOption (the display-facing shape) since the
// UI never needs these raw rate fields -- only calculateVehicleFares() does.
interface VehicleRateConfig {
  baseFare: number;
  perKm: number;
  perMinute: number;
  perMinuteWaiting: number;
  minFare: number;
  vehicleMultiplier: number;
  nightRateMultiplier: number;
  peakMultiplier: number;
}

/** Pure mapping from vehicle_classes_public rows to the two shapes the store keeps -- shared by both the cache-hit and fresh-fetch paths in fetchVehicleOptions() below, so a cache hit recomputes the same thing a fresh fetch would, never a stale shortcut. */
function buildVehicleCatalog(rows: VehicleClassRow[]): {
  vehicleOptions: VehicleOption[];
  vehicleRates: Partial<Record<VehicleType, VehicleRateConfig>>;
} {
  const vehicleRates: Partial<Record<VehicleType, VehicleRateConfig>> = {};
  const vehicleOptions: VehicleOption[] = [];

  rows.forEach((row) => {
    // e.g. the "Bicycle" class -- nullable, not part of VehicleType's
    // ordering enum yet, so there's no valid VehicleOption.id for it.
    if (!row.vehicle_type) return;

    const baseFare = Number(row.base_fare);
    const perKm = Number(row.per_km);
    const perMinute = Number(row.per_minute);
    const perMinuteWaiting = Number(row.per_minute_waiting);
    const minFare = Number(row.min_fare);
    const vehicleMultiplier = Number(row.vehicle_multiplier);
    // Falls back to 1.0 (no-op) if null or 0 in the DB -- same convention
    // as vehicleMultiplier, but explicit here since an admin leaving these
    // unset should never zero out a fare.
    const nightRateMultiplier = Number(row.night_rate_multiplier) || 1.0;
    const peakMultiplier = Number(row.peak_multiplier) || 1.0;

    vehicleRates[row.vehicle_type] = {
      baseFare,
      perKm,
      perMinute,
      perMinuteWaiting,
      minFare,
      vehicleMultiplier,
      nightRateMultiplier,
      peakMultiplier,
    };

    vehicleOptions.push({
      id: row.vehicle_type,
      name: row.name,
      description: row.description ?? '',
      // Temporary default until real icon rendering is wired up --
      // falls back to VehicleCard's hardcoded map when no SVG is set.
      icon: row.icon_svg_url || vehicleIcons[row.vehicle_type],
      // Floor value (what a zero-distance/duration trip would cost) so the
      // picker shows a real admin-configured number even before a route
      // is calculated, instead of an arbitrary mock fare.
      estimatedFare: parseFloat((vehicleMultiplier * minFare).toFixed(2)),
      eta: 0,
      capacity: row.max_capacity ?? 0,
    });
  });

  return { vehicleOptions, vehicleRates };
}

// A stable, order-independent key for "this exact pickup+destination pair",
// shared by calculateVehicleFares() (which stamps fareEstimateRouteKey with
// it once a calculation actually finishes) and any screen that needs to
// confirm vehicleOptions[].estimatedFare/eta still belongs to the route
// currently on screen (compare against its own pickup/destination with this
// same function) instead of trusting a leftover value from a route that has
// since changed. Exact lat/lng, not rounded: both sides always read the
// same pickup/destination object fields off this store, so there is no
// GPS-drift concern here (unlike the rounded keys screens use to decide
// whether to trigger a new calculation at all).
export function buildFareRouteKey(pickup: Location | null, destination: Location | null): string | null {
  if (!pickup || !destination) return null;
  return `${pickup.latitude},${pickup.longitude}|${destination.latitude},${destination.longitude}`;
}

// Guards calculateVehicleFares() against an older call's response arriving
// after a newer call has already started (or finished) for a different
// route -- see that function's own comment. Module-level, like
// vehicleClassesCache/rideHistoryFetchedAt above: purely a sequencing
// detail, not state any screen needs to read.
let fareRequestSeq = 0;

export const useRideStore = create<RideState>((set, get) => ({
  // Initial state
  mode: 'taxi',
  selectedVehicle: 'economy',
  status: 'idle',
  paymentMethod: 'cash',
  pickup: null,
  destination: null,
  isPickupManual: false,
  pickupServiceAreaAvailable: null,
  customerHex9: null,
  routeCoordinates: [],
  routeDistance: null,
  routeDuration: null,
  routeDistanceKm: null,
  routeDurationMinutes: null,
  orderId: null,
  orderFare: null,
  scheduledFor: null,
  bookingFor: null,
  driverInstructions: '',
  activeTrip: null,
  fareReceipt: null,
  dispatchNotice: null,
  rideHistory: [],
  isLoadingHistory: false,
  isLoadingMoreHistory: false,
  historyHasMore: false,
  vehicleOptions: [],
  vehicleRates: {},
  isFareCalculating: false,
  fareEstimateRouteKey: null,

  // Simple setters
  setMode: (mode) => set({ mode }),
  setVehicle: (vehicle) => set({ selectedVehicle: vehicle }),
  setStatus: (status) => {
    const { status: prev, orderId } = get();
    // The matching overlay is dismissed via setStatus('idle') (CustomerHome),
    // so the pending backend order and its realtime subscription must be torn
    // down here, not just the local status flag.
    if (prev === 'matching' && status === 'idle' && orderId) {
      stopWatchingOrder(orderId);
      void cancelTrackedOrder(orderId);
      set({ status, orderId: null, orderFare: null, dispatchNotice: null });
      return;
    }
    set({ status });
  },
  clearDispatchNotice: () => set({ dispatchNotice: null }),
  setPaymentMethod: (method) => set({ paymentMethod: method }),
  setPickup: (location, manual = false) => {
    // Calculate hex9 if location is provided
    const customerHex9 = location ? getHex9(location.latitude, location.longitude) : null;
    const previous = get();

    // A live-GPS fix that stays in the same H3 cell as the current live
    // pickup keeps the known availability: GPS drift must not re-check.
    if (
      location &&
      !manual &&
      !previous.isPickupManual &&
      previous.pickup &&
      previous.customerHex9 === customerHex9 &&
      previous.pickupServiceAreaAvailable !== null
    ) {
      set({ pickup: location, isPickupManual: manual, customerHex9 });
      return;
    }

    // Any other pickup change (new cell, manual search, map pin) re-checks
    // Checkpoint 2 below -- reset to "unknown" here so a stale true/false
    // from the previous pickup never briefly shows against the new one.
    set({ pickup: location, isPickupManual: manual, customerHex9, pickupServiceAreaAvailable: null });

    if (!location) return;

    get().checkServiceAreaAvailable(location.latitude, location.longitude, { fresh: manual }).then((available) => {
      // A newer pickup may have already superseded this one while the RPC
      // was in flight -- only apply the result if it's still current.
      if (get().pickup === location) {
        set({ pickupServiceAreaAvailable: available });
      }
    });
  },
  // Checkpoint 1 (informational home-screen banner) and Checkpoint 2 (the
  // real pickup gate, via setPickup above) both call this. Always calls the
  // server-side is_within_service_area() RPC -- never reimplement the
  // polygon/radius math here. Fails open (returns true) on any RPC/network
  // error: this is a UX convenience layer only, the real enforcement is the
  // order_area_validation_trigger on `orders`, so a transient failure here
  // must never block a booking the server would otherwise accept.
  // Results are cached per H3 cell (see serviceAreaCache); errors are never
  // cached so the next check retries.
  checkServiceAreaAvailable: async (lat, lng, options) => {
    const cell = getHex9(lat, lng);
    const cached = serviceAreaCache.get(cell);
    if (!options?.fresh && cached && Date.now() - cached.at < SERVICE_AREA_CACHE_MS) {
      return cached.available;
    }

    const inFlight = serviceAreaInFlight.get(cell);
    if (inFlight) return inFlight;

    const request = (async () => {
      const { available, errorMessage } = await isWithinServiceArea(lat, lng);
      if (errorMessage) {
        console.error('Failed to check service area availability:', errorMessage);
        return true;
      }
      serviceAreaCache.set(cell, { available, at: Date.now() });
      return available;
    })().finally(() => {
      serviceAreaInFlight.delete(cell);
    });

    serviceAreaInFlight.set(cell, request);
    return request;
  },
  setDestination: (location) => set({ destination: location }),
  setRouteData: (coords, distance, duration, distanceMeters, durationSeconds) => set({
    routeCoordinates: coords,
    routeDistance: distance,
    routeDuration: duration,
    routeDistanceKm: distanceMeters / 1000,
    routeDurationMinutes: durationSeconds / 60,
  }),
  clearRoute: () => set({
    routeCoordinates: [],
    routeDistance: null,
    routeDuration: null,
    routeDistanceKm: null,
    routeDurationMinutes: null,
  }),
  setScheduledFor: (date) => set({ scheduledFor: date }),
  setBookingFor: (booking) => set({ bookingFor: booking }),
  setDriverInstructions: (instructions) => set({ driverInstructions: instructions }),
  setActiveTrip: (trip) => set({ activeTrip: trip }),

  // Dismisses the final-fare popup and takes the customer to the rating
  // screen — the same navigation applyOrderUpdate's 'completed' case used to
  // fire immediately.
  dismissFareReceipt: () => {
    const { fareReceipt } = get();
    set({ fareReceipt: null });
    if (fareReceipt) {
      router.replace({ pathname: '/rating/[id]', params: { id: fareReceipt.rideId } });
    }
  },

  // Fetches active vehicle classes and their live admin-configured rates
  // from vehicle_classes_public. Called on every CustomerHome mount and on
  // every foreground resume (see CustomerHome.tsx), but this is cheap: a
  // cache hit within VEHICLE_CLASSES_CACHE_MS never calls the network at
  // all, and concurrent callers share one in-flight request instead of each
  // starting their own. `force: true` bypasses the cache (e.g. an explicit
  // pull-to-refresh) but still shares an in-flight request with anyone else
  // already fetching. The server remains authoritative for the actual fare
  // at booking time (order_creation_fare_trigger) regardless of how stale
  // this preview cache is -- see calculateVehicleFares().
  fetchVehicleOptions: async (options) => {
    const force = options?.force ?? false;

    if (!force && vehicleClassesCache && Date.now() - vehicleClassesCache.at < VEHICLE_CLASSES_CACHE_MS) {
      set(buildVehicleCatalog(vehicleClassesCache.rows));
      return;
    }

    const request =
      vehicleClassesInFlight ??
      fetchActiveVehicleClasses().finally(() => {
        vehicleClassesInFlight = null;
      });
    vehicleClassesInFlight = request;

    const { rows, errorMessage } = await request;
    if (errorMessage) {
      console.error('Failed to fetch vehicle options:', errorMessage);
      // Never cached: the next call (mount, resume, or retry) tries again
      // instead of persisting a failure as if it were fresh data.
      return;
    }

    vehicleClassesCache = { rows, at: Date.now() };
    set(buildVehicleCatalog(rows));
  },

  // Calculates real per-vehicle fares/ETAs for the current pickup/destination
  // pair, replacing the floor estimatedFare/eta on vehicleOptions with values
  // derived from the actual route distance/duration. Uses the same rates
  // (vehicleRates, from vehicle_classes_public) that calculate_fare_breakdown()
  // uses server-side, so the preview always matches whatever an admin has
  // configured -- never reimplement this formula with local constants.
  //
  // Guarded against out-of-order resolution (requirement: a stale response
  // must never overwrite a newer route's result): requestId/fareRequestSeq
  // is the standard "ignore a superseded async response" pattern -- only the
  // call that is still the latest one when its request resolves is allowed
  // to apply its result or clear isFareCalculating. A call that has since
  // been superseded (pickup/destination changed again, triggering a newer
  // call) silently no-ops instead of writing stale numbers over a newer
  // call's -- still in-flight or already-applied -- result.
  calculateVehicleFares: async () => {
    const { pickup, destination, vehicleRates } = get();
    if (!pickup || !destination) return;

    const requestKey = buildFareRouteKey(pickup, destination);
    const requestId = ++fareRequestSeq;

    set({ isFareCalculating: true });

    try {
      const matrix = await getDistanceMatrix([pickup], [destination]);
      if (requestId !== fareRequestSeq) return; // superseded by a newer call
      const result = matrix?.[0];
      if (!result) return;

      const distanceKm = result.distance.value / 1000;
      const durationMinutes = result.duration.value / 60;
      const eta = Math.max(1, Math.round(durationMinutes));
      // Mirrors the server's night/peak window check (calculate_fare_breakdown)
      // so the preview matches what will actually be charged at booking time.
      const surchargeType = getActiveFareSurcharge();

      set((s) => ({
        vehicleOptions: s.vehicleOptions.map((vehicle) => {
          const rate = vehicleRates[vehicle.id];
          if (!rate) return { ...vehicle, eta };

          const surchargeMultiplier =
            surchargeType === 'night'
              ? rate.nightRateMultiplier
              : surchargeType === 'peak'
                ? rate.peakMultiplier
                : 1.0;

          const subtotal = rate.baseFare + distanceKm * rate.perKm + durationMinutes * rate.perMinute;
          const total = rate.vehicleMultiplier * surchargeMultiplier * Math.max(subtotal, rate.minFare);

          return {
            ...vehicle,
            estimatedFare: parseFloat(total.toFixed(2)),
            eta,
          };
        }),
        fareEstimateRouteKey: requestKey,
      }));
    } catch (error) {
      console.error('Failed to calculate vehicle fares:', error);
    } finally {
      // Only the still-latest call may clear the flag -- a superseded call
      // finishing (success or error) must never flip isFareCalculating back
      // to false while a newer call it was replaced by is still in flight.
      if (requestId === fareRequestSeq) {
        set({ isFareCalculating: false });
      }
    }
  },

  refreshOrder: () => {
    const { orderId } = get();
    if (orderId) void fetchAndApplyOrder(orderId);
  },

  // Request ride - inserts a pending order and listens for status changes
  requestRide: async () => {
    const state = get();
    if (!state.pickup || !state.destination) return;

    // Defensive guard: the realtime socket authenticates with whatever
    // access token is set on the InsForge client at connect time. authed
    // only flips true once setAccessToken() has already run (see
    // authStore.hydrate / Login / Otp / Signup) — without this, subscribing
    // to `order:${orderId}` would fail RLS with 'Not authorized to subscribe'
    // and the booking would run on the polling fallback only.
    const { hydrated, authed } = useAuthStore.getState();
    if (!hydrated || !authed) {
      console.error('Failed to request ride: auth session not ready for realtime.');
      return;
    }

    // Never create an order from an unset (0,0) or out-of-range point -- the
    // pickup is where dispatch searches for drivers. GPS readiness itself
    // never blocks here: the pickup already on the map is used as-is.
    if (
      !isValidCoordinate(state.pickup.latitude, state.pickup.longitude) ||
      !isValidCoordinate(state.destination.latitude, state.destination.longitude)
    ) {
      set({ dispatchNotice: 'invalid_location' });
      return;
    }

    perfStart('booking');
    set({ status: 'matching' });

    // Crash protection, step 1: an earlier request this device never got an
    // answer for (crash, timeout) may already have created a ride. Resolve
    // it with the backend before creating another -- resume it if it's
    // open, and never risk a duplicate when that can't be checked. Only
    // costs a request when such a record exists.
    const customerId = await resolveCustomerId();
    if (customerId) {
      const check = await reconcileTaxiRecord(customerId);
      if (check.kind === 'unverified') {
        if (get().status === 'matching') set({ status: 'idle', dispatchNotice: 'request_failed' });
        return;
      }
      if (check.kind === 'open') {
        await resumeTaxiOrder(check.order);
        return;
      }
    }

    // Step 2: record the intent BEFORE sending, so a crash between the
    // insert and its answer is recoverable (step 1 on the next booking, or
    // restoreActiveRide on the next start).
    const scope = customerRecoveryScope('taxi');
    const intentKey = generateUuidV4();
    if (scope) {
      noteRecoveryWrite(
        'taxi intent',
        await tripRecovery.save(scope, { orderType: 'taxi', localState: 'creating', idempotencyKey: intentKey }, { replace: true })
      );
    }

    // Distance Matrix gives the authoritative distance/duration for the fare
    // at booking time; falls back to the Directions-based route estimate
    // (routeDistanceKm/routeDurationMinutes, already on state from the map
    // preview) if the API call fails. With an estimate on hand, a slow
    // response is capped so it can't hold up the booking; without one there
    // is no safe fallback, so it waits as before.
    let distanceKm = state.routeDistanceKm ?? 0;
    let durationMinutes = state.routeDurationMinutes ?? 0;
    const hasRouteEstimate = state.routeDistanceKm != null && state.routeDistanceKm > 0;
    try {
      const matrix = await getDistanceMatrix(
        [state.pickup],
        [state.destination],
        'driving',
        hasRouteEstimate ? DISTANCE_MATRIX_TIMEOUT_MS : undefined
      );
      perfMark('booking', 'distance_matrix', matrix ? 'ok' : 'fallback');
      const result = matrix?.[0];
      if (result) {
        distanceKm = result.distance.value / 1000;
        durationMinutes = result.duration.value / 60;
      }
    } catch (error) {
      console.error('Distance Matrix lookup failed, using route estimate:', error);
    }

    const { order, errorMessage } = await createOrder({
      pickup: state.pickup,
      dropoff: state.destination,
      vehicleType: state.selectedVehicle,
      paymentMethod: state.paymentMethod,
      distanceKm,
      durationMinutes,
    });

    if (!order) {
      console.error('Failed to create order:', errorMessage);
      // A definite refusal created nothing: drop the intent. A network
      // failure might still have created the order, so the intent stays for
      // step 1 to resolve -- never dropped just because the network failed.
      if (scope && !isTransientFailureMessage(errorMessage)) {
        noteRecoveryWrite('taxi intent refused', await tripRecovery.discardIntent(scope, { idempotencyKey: intentKey, orderId: null }));
      }
      // Only tell the customer if they're still waiting on this request
      // (they may have dismissed the overlay while it was in flight).
      const stillWaiting = get().status === 'matching';
      set({ status: 'idle', ...(stillWaiting ? { dispatchNotice: 'request_failed' as const } : null) });
      return;
    }

    // Step 3: the backend confirmed the order -- attach its id to the intent.
    if (scope) {
      noteRecoveryWrite(
        'taxi created',
        await tripRecovery.update(
          scope,
          { idempotencyKey: intentKey, orderId: null },
          { orderId: order.id, localState: 'active', backendStatus: toRecoveryStatus(order.status) ?? 'pending', verified: true }
        )
      );
    }

    // The user may have dismissed the matching overlay while the insert was
    // in flight — don't leave an orphaned pending order behind.
    if (get().status !== 'matching') {
      void cancelTrackedOrder(order.id);
      return;
    }

    set({ orderId: order.id, orderFare: order.fareAmount, dispatchNotice: null });
    perfMark('booking', 'order_created', order.id.slice(0, 8));

    // Fallback armed first: the order is dispatched the moment it's inserted
    // (and drivers have accepted within ~1-2s of an offer), so no window may
    // exist where neither realtime nor the poll is watching it.
    startOrderPolling(order.id);

    // The order exists and is being dispatched whether or not the realtime
    // channel can be joined right now, so a subscribe failure never cancels
    // it: the polling fallback keeps the booking current and retries the
    // subscribe (attachOrderRealtime) until realtime is available again.
    await attachOrderRealtime(order.id);

    // The user may have cancelled while the subscription was being set up
    // (setStatus already cancelled the order, stopped the poll, and
    // attachOrderRealtime has dropped the channel).
    if (get().orderId !== order.id) return;
    perfMark('booking', isSubscribedToOrder(order.id) ? 'realtime_joined' : 'realtime_unavailable');

    // Anything published before the channel was joined was never delivered:
    // read the row once now instead of waiting for the next poll tick.
    void fetchAndApplyOrder(order.id);
  },

  // Realtime order_updated events (and the polling fallback) drive the booking
  // through pending → accepted → in_progress → completed / cancelled / expired.
  // A driver cancellation sends an accepted order back to pending
  // (cancelled_by = 'driver'), and a replacement driver accepts it again.
  applyOrderUpdate: (update) => {
    const state = get();
    if (update.id !== state.orderId) return;
    recordTaxiStatus(update);

    switch (update.status) {
      case 'pending': {
        // Still searching. If this order was already assigned, the driver
        // cancelled and 2Go is finding another one: drop the stale driver and
        // trip, and go back to the matching screen (the trip screen redirects
        // home once activeTrip is cleared).
        const driverCancelled = update.cancelled_by === 'driver' || (update.reassignment_count ?? 0) > 0;
        if (driverCancelled && (state.activeTrip || state.dispatchNotice !== 'driver_cancelled')) {
          set({ status: 'matching', activeTrip: null, dispatchNotice: 'driver_cancelled' });
        }
        return;
      }

      case 'accepted': {
        // A different driver than the one on screen means a replacement
        // accepted (even if the 'pending' event in between was missed).
        const isReplacement = !!state.activeTrip && state.activeTrip.driver.id !== update.driver_id;
        const existing = isReplacement ? null : state.activeTrip;
        const arrivedStatus = update.driver_arrived_at ? 'waiting' : 'driver_assigned';
        const acceptedAt = update.accepted_at ? new Date(update.accepted_at) : existing?.acceptedAt;
        const trip: ActiveTrip = existing
          ? {
              ...existing,
              status: update.driver_arrived_at ? 'waiting' : existing.status,
              estimatedArrival: update.estimated_arrival_minutes ?? existing.estimatedArrival,
              acceptedAt: acceptedAt ?? existing.acceptedAt,
              ...mergeDriverTelemetry(update, existing),
            }
          : {
              id: update.id,
              status: arrivedStatus,
              pickup: state.pickup!,
              destination: state.destination!,
              // Placeholder until the driver row is fetched below, so the trip
              // card appears as soon as the order is accepted
              driver: {
                id: update.driver_id ?? '',
                name: 'Your driver',
                phone: '',
                rating: 0,
                tripsCompleted: 0,
              },
              vehicle: { model: '', color: '', plate: '' },
              estimatedArrival: update.estimated_arrival_minutes ?? 0,
              fare: state.orderFare ?? 0,
              // Start of the cancellation window — this branch only runs once,
              // the first time the order is seen as accepted.
              acceptedAt: acceptedAt ?? new Date(),
              ...mergeDriverTelemetry(update),
            };

        set({
          status: 'active',
          activeTrip: trip,
          ...(!existing
            ? { dispatchNotice: (update.reassignment_count ?? 0) > 0 ? 'new_driver' : null }
            : null),
        });

        // First time this order shows up as accepted — take the customer to
        // the live tracking screen. Every telemetry ping re-fires this same
        // 'accepted' case (status doesn't change), so this must only fire once.
        // A replacement driver arriving while the trip screen is already open
        // just refreshes it in place.
        if (!state.activeTrip) {
          perfMark('booking', 'driver_assigned_seen', lastRealtimeEventAt && Date.now() - lastRealtimeEventAt < 50 ? 'via realtime' : 'via poll');
          perfLag('booking', 'assignment_update', update.accepted_at);
          router.push('/(customer)/trip');
        }

        if (!existing && update.driver_id) {
          fetchOrderDriver(update.driver_id).then((assigned) => {
            const current = get();
            if (!assigned || current.orderId !== update.id || !current.activeTrip) return;
            set({
              activeTrip: {
                ...current.activeTrip,
                driver: assigned.driver,
                vehicle: assigned.vehicle,
              },
            });
          });
        }
        return;
      }

      case 'in_progress': {
        const trip = state.activeTrip;
        if (!trip) return;
        set({
          status: 'active',
          activeTrip: {
            ...trip,
            status: 'in_progress',
            startedAt: update.trip_started_at ? new Date(update.trip_started_at) : trip.startedAt,
            estimatedArrival: update.estimated_arrival_minutes ?? trip.estimatedArrival,
            ...mergeDriverTelemetry(update, trip),
          },
        });
        return;
      }

      case 'completed': {
        const trip = state.activeTrip;
        get().completeRide(update);
        // completeRide() already pushed a matching entry into rideHistory
        // under the same id, which the rating screen reads back out. The
        // fare popup is shown first; dismissFareReceipt() does the
        // navigation to rating once the customer taps OK.
        if (trip) {
          const fare = update.fare_amount != null ? Number(update.fare_amount) : trip.fare;
          set({ fareReceipt: { rideId: trip.id, fare, paymentMethod: state.paymentMethod } });
        }
        return;
      }

      case 'cancelled':
      case 'expired': {
        // Expired unmatched (no drivers left) or cancelled by 2Go — clean up
        // locally and tell the customer. A customer's own cancellation never
        // gets here (cancelRide/setStatus clear orderId first).
        stopWatchingOrder(update.id);
        const notice: DispatchNotice | null =
          update.status === 'expired' ? 'no_drivers' : update.cancelled_by === 'customer' ? null : 'ride_cancelled';
        set({ status: 'idle', activeTrip: null, orderId: null, orderFare: null, dispatchNotice: notice });
        return;
      }
    }
  },

  restoreActiveRide: async (customerId, options) => {
    const fromResume = options?.fromResume ?? false;
    // Recorded unconditionally (even if the guards below bail out) so the
    // resume watcher always knows which customer to re-check for, without
    // needing its own separate wiring into CustomerHome.
    lastRestoreCustomerId = customerId;
    ensureRestoreResumeWatch();

    const state = get();
    if (state.orderId || state.status !== 'idle' || isRestoringRide) return false;
    const { hydrated, authed } = useAuthStore.getState();
    if (!hydrated || !authed) return false;
    // One-shot per customer per app session for a plain call -- repeated
    // CustomerHome mounts (Discover <-> Home navigation) must not re-ask the
    // server every time. A genuine foreground resume (fromResume) always
    // re-verifies regardless.
    if (!fromResume && restoredForCustomerId === customerId) return false;

    isRestoringRide = true;
    restoredForCustomerId = customerId;
    let order: ActiveCustomerOrder | null = null;
    let foundByLookup = false;
    try {
      // Local first: only a booking this device recorded leads to a read --
      // one targeted check of that order (or, for a create whose answer was
      // lost, of the customer's open ride).
      const scope = customerRecoveryScope('taxi');
      const hasRecord = scope ? await tripRecovery.has(scope) : false;
      if (hasRecord) {
        set({ bookingRecoveryState: 'verifying' });
        const check = await reconcileTaxiRecord(customerId);
        if (check.kind === 'unverified') {
          // Never dropped for lack of network: kept, shown as reconnecting,
          // retried with backoff (and on every return to the foreground).
          set({ bookingRecoveryState: 'reconnecting' });
          taxiRecoveryRetry.schedule();
          return false;
        }
        if (check.kind === 'open') order = check.order;
      } else if (!(await isRecoveryDeviceChecked('customer'))) {
        // No record on a device that has never checked (first run of this
        // version, reinstall, new phone): ONE lookup, never repeated.
        const result = await fetchActiveCustomerOrder(customerId, 'ride');
        if (result.errorMessage) {
          if (__DEV__) console.warn('[rideStore] Active order lookup failed:', result.errorMessage);
          return false;
        }
        void markRecoveryDeviceChecked('customer');
        order = result.order;
        foundByLookup = !!order;
      }
    } finally {
      isRestoringRide = false;
    }
    taxiRecoveryRetry.reset();
    set({ bookingRecoveryState: 'idle' });
    // A booking started while the lookup was in flight wins.
    if (!order || get().orderId || get().status !== 'idle') return false;

    const scope = customerRecoveryScope('taxi');
    const status = toRecoveryStatus(order.status);
    if (foundByLookup && scope && status) {
      noteRecoveryWrite(
        'taxi recovered',
        await tripRecovery.save(
          scope,
          { orderType: 'taxi', orderId: order.id, localState: 'active', backendStatus: status, backendUpdatedAt: order.updated_at, verified: true },
          { replace: true }
        )
      );
    }
    return resumeTaxiOrder(order);
  },

  bookingRecoveryState: 'idle',
  retryBookingRecovery: () => {
    const customerId = lastRestoreCustomerId;
    if (!customerId) return;
    taxiRecoveryRetry.reset();
    void get().restoreActiveRide(customerId, { fromResume: true });
  },

  // Cancel ride
  cancelRide: (reason?: CancellationReason, note?: string) => {
    const state = get();

    // Once the 1-minute post-acceptance cancellation window has closed, the
    // customer can no longer cancel — silently no-op instead of cancelling.
    if (state.activeTrip && Date.now() - state.activeTrip.acceptedAt.getTime() >= CANCELLATION_WINDOW_MS) {
      return;
    }

    if (state.orderId) {
      stopWatchingOrder(state.orderId);
      // The reason is stored with the order (customer_cancel_order).
      void cancelTrackedOrder(state.orderId, reason);
    }

    // Add to history if was active
    if (state.activeTrip) {
      const cancelledRide: RideHistoryItem = {
        id: state.activeTrip.id,
        date: new Date(),
        pickup: state.activeTrip.pickup,
        destination: state.activeTrip.destination,
        status: 'cancelled',
        vehicleType: state.selectedVehicle,
        mode: state.mode,
        driver: state.activeTrip.driver,
        cancellationReason: reason,
        cancellationNote: note,
      };

      set((s) => ({
        rideHistory: [cancelledRide, ...s.rideHistory],
      }));
      // The list just changed locally (optimistically) -- invalidate the
      // cache clock so the next fetchRideHistory() call (whatever triggers
      // it) treats this as stale and reconciles with the server's real row
      // instead of being skipped as "still fresh".
      rideHistoryFetchedAt = 0;
    }

    // Reset
    set({
      status: 'idle',
      activeTrip: null,
      orderId: null,
      orderFare: null,
      dispatchNotice: null,
    });
  },

  // Complete ride. update carries the real fare_amount and start/completed
  // timestamps from the order row when driven by a realtime 'completed'
  // event; called with no argument by the legacy dev-only "End Trip" button
  // (ActiveTripCard), which falls back to the previous estimate/mock duration.
  completeRide: (update) => {
    const state = get();

    if (state.orderId) {
      stopWatchingOrder(state.orderId);
    }

    if (state.activeTrip) {
      const fare = update?.fare_amount != null ? Number(update.fare_amount) : state.activeTrip.fare;
      const duration =
        update?.trip_started_at && update?.completed_at
          ? Math.max(
              0,
              Math.round(
                (new Date(update.completed_at).getTime() - new Date(update.trip_started_at).getTime()) / 60000
              )
            )
          : 15 + Math.floor(Math.random() * 20);

      const completedRide: RideHistoryItem = {
        id: state.activeTrip.id,
        date: new Date(),
        pickup: state.activeTrip.pickup,
        destination: state.activeTrip.destination,
        status: 'completed',
        fare,
        driver: state.activeTrip.driver,
        vehicleType: state.selectedVehicle,
        mode: state.mode,
        duration,
      };

      set((s) => ({
        rideHistory: [completedRide, ...s.rideHistory],
        status: 'completed',
        activeTrip: null,
        orderId: null,
        orderFare: null,
      }));

      // Backfills the full real history (this trip plus any earlier ones) from
      // orders directly, replacing the completedRide placeholder above.
      // force: true -- this must never be skipped by the cache TTL just
      // because something else fetched history a moment ago.
      get().fetchRideHistory({ force: true });
    } else {
      set({ orderId: null, orderFare: null });
    }
  },

  // Records the customer's optional star rating (1-5, skippable) and
  // persists it to InsForge -- a trigger recomputes the driver's rating
  // average. Updates the local history entry optimistically either way.
  rateRide: async (rideId, rating, comment) => {
    const ride = get().rideHistory.find((r) => r.id === rideId);

    set((s) => ({
      rideHistory: s.rideHistory.map((r) => (r.id === rideId ? { ...r, rating } : r)),
    }));

    if (!ride?.driver) return;
    const errorMessage = await submitRating(rideId, ride.driver.id, rating, comment);
    if (errorMessage) {
      console.error('Failed to submit rating:', errorMessage);
    }
  },

  // Replaces rideHistory with the customer's real completed/cancelled orders
  // from InsForge, including an empty result — an empty history is a real
  // state the screen needs to show, not something to mask with stale data.
  // Cached for RIDE_HISTORY_CACHE_MS (DiscoverScreen and ActivityScreen both
  // call this far more often than the data can change) and deduplicated
  // in-flight, the same pattern as fetchVehicleOptions() above.
  fetchRideHistory: async (options) => {
    const force = options?.force ?? false;
    ensureRideHistoryResumeWatch();

    if (!force && rideHistoryFetchedAt && Date.now() - rideHistoryFetchedAt < RIDE_HISTORY_CACHE_MS) {
      return;
    }

    if (rideHistoryInFlight) return rideHistoryInFlight;

    const request = (async () => {
      set({ isLoadingHistory: true });
      try {
        const history = await fetchCustomerOrderHistory();
        set({ rideHistory: history, historyHasMore: history.length >= RIDE_HISTORY_PAGE_SIZE });
        rideHistoryFetchedAt = Date.now();
      } finally {
        set({ isLoadingHistory: false });
      }
    })().finally(() => {
      rideHistoryInFlight = null;
    });

    rideHistoryInFlight = request;
    return request;
  },

  // Appends the next (older) page of history.
  loadMoreRideHistory: async () => {
    const { rideHistory, historyHasMore, isLoadingMoreHistory, isLoadingHistory } = get();
    if (!historyHasMore || isLoadingMoreHistory || isLoadingHistory) return;

    set({ isLoadingMoreHistory: true });
    try {
      const page = await fetchCustomerOrderHistory({ offset: rideHistory.length });
      set((state) => {
        const knownIds = new Set(state.rideHistory.map((r) => r.id));
        return {
          rideHistory: [...state.rideHistory, ...page.filter((r) => !knownIds.has(r.id))],
          historyHasMore: page.length >= RIDE_HISTORY_PAGE_SIZE,
        };
      });
    } finally {
      set({ isLoadingMoreHistory: false });
    }
  },

  // Reset all ride state
  resetRide: () => {
    const { orderId } = get();
    if (orderId) {
      stopWatchingOrder(orderId);
    }
    // Logout (AccountScreen) and account changes call resetRide() -- clear
    // the restoration guards so a fresh login (same or different customer)
    // gets a genuine startup restoration check instead of being skipped as
    // "already done" for a customerId from a previous session.
    restoredForCustomerId = null;
    lastRestoreCustomerId = null;
    // Recovery records are kept: they belong to the signed-in user (keyed by
    // auth id), so a sign-out never exposes or loses them.
    lastRecordedTaxiStatus = null;
    taxiRecoveryRetry.reset();
    // A different customer logging in right after this one must not see the
    // previous customer's history reused from the cache as "still fresh".
    rideHistoryFetchedAt = 0;
    set({
      mode: 'taxi',
      selectedVehicle: 'economy',
      status: 'idle',
      paymentMethod: 'cash',
      pickup: null,
      destination: null,
      isPickupManual: false,
      pickupServiceAreaAvailable: null,
      customerHex9: null,
      scheduledFor: null,
      bookingFor: null,
      driverInstructions: '',
      activeTrip: null,
      fareReceipt: null,
      dispatchNotice: null,
      orderId: null,
      orderFare: null,
      bookingRecoveryState: 'idle',
    });
  },
}));

