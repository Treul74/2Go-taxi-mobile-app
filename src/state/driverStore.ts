import { getHex9, getNearbyHexes } from '@/core/spatialEngine';
import { calculateDistanceKm } from '@/lib/distance';
import {
  acceptOffer,
  cancelAcceptedOrder,
  completeOrderTrip,
  declineOffer,
  DRIVER_CANCEL_ERROR_MESSAGES,
  fetchAssignedDeliveryDetails,
  fetchAssignedOrderStatus,
  fetchCurrentOffer,
  fetchMyActiveTrip,
  fetchMyTripById,
  fetchOrderCustomer,
  isSubscribedToOfferHints,
  subscribeToOfferHints,
  unsubscribeFromOfferHints,
  markDriverArrived,
  markDriverArrivedDropoff,
  OFFER_ERROR_MESSAGES,
  OFFER_NETWORK_ERROR_MESSAGE,
  startOrderTrip,
  type AssignedOrderState,
  type DispatchOfferPayload,
  type DriverCancellationReason,
} from '@/features/driver/services/driverOrders';
import { updateDriverLocation } from '@/features/driver/services/driverLocation';
import { fetchDriverPerformanceStats } from '@/features/driver/services/driverStats';
import { setDriverStatus } from '@/services/accounts';
import { submitDriverRating } from '@/services/ratings';
import {
  driverRecoveryScope,
  isRecoveryDeviceChecked,
  isTerminalBackendStatus,
  markRecoveryDeviceChecked,
  noteRecoveryWrite,
  toRecoveryStatus,
  tripRecovery,
} from '@/services/tripRecovery';
import { perfMark, perfStart } from '@/lib/perfTrace';
import { isTransientFailureMessage, withRetry } from '@/lib/withRetry';
import { useAuthStore } from '@/state/authStore';
import { useDriverWalletStore } from '@/state/driverWalletStore';
import { useUserStore } from '@/state/userStore';
import type { VehicleType } from '@/types';
import type { DriverStats, IncomingRequest, TripCompletionInput, TripSummary } from '@/features/driver/types';
import { AppState, type NativeEventSubscription } from 'react-native';
import { create } from 'zustand';

// Intervals outside of store to avoid type issues with Node vs Browser types
let expiryInterval: ReturnType<typeof setInterval> | null = null;
let pollInterval: ReturnType<typeof setInterval> | null = null;
let appStateSubscription: NativeEventSubscription | null = null;
let isPollingOffer = false;
// Bumped whenever what the driver may be offered changes (online/offline,
// accept, decline, reset). A poll that started before the bump drops its
// result, so a slow response can never put back an offer the driver has
// already answered, or show one after going offline.
let offerGeneration = 0;
// Offers this driver already answered. A poll that raced the answer (the
// server hadn't processed it yet) must not bring the card back. Cleared on
// every online/offline switch, so it stays small.
const answeredOfferIds = new Set<string>();
// Blocks a second accept tap while the first is in flight.
let isAcceptingOffer = false;
// One-shot startup sync of drivers.driver_status (see syncOfflineStatus).
let offlineSyncPromise: Promise<void> | null = null;
let offlineSyncedForDriverId: string | null = null;

/** Invalidates any in-flight offer poll and forgets answered offers. */
function resetOfferTracking() {
  offerGeneration += 1;
  answeredOfferIds.clear();
}

// k-ring radius (in hex cells) around the driver's hex9, kept in
// nearbyHexes for map display. Ride matching itself is server-side now
// (sequential dispatch), so this no longer filters requests.
const NEARBY_HEX_RING = 6;

// Offers are made server-side, one driver at a time, and live for 20 s.
// Realtime offer hints (driver_offer:<id>, see subscribeToOfferHints) are the
// primary signal: a hint triggers an immediate re-read. Polling is the
// fallback -- every OFFER_POLL_MS while hints are unavailable or an offer is
// on screen, relaxed to OFFER_POLL_WITH_REALTIME_MS while hints are joined
// and nothing is showing. The tick itself stays at OFFER_POLL_MS.
const OFFER_POLL_MS = 4000;
const OFFER_POLL_WITH_REALTIME_MS = 8000;
/** While hints are unavailable, retry joining them this often (and on every resume). */
const OFFER_HINT_RETRY_MS = 60000;
/** Server offer lifetime (dispatch_offer_ttl()); used only to report how old an offer was when first seen. */
const OFFER_TTL_SECONDS = 20;
let lastOfferPollAt = 0;
let pollRequestedDuringFlight = false;
let offerHintDriverId: string | null = null;
let lastOfferHintAttemptAt = 0;

/** Joins the offer-hint channel for the online driver (no-op if joined or offline). */
function attachOfferHints() {
  const driverId = offerHintDriverId;
  if (!driverId || isSubscribedToOfferHints()) return;
  lastOfferHintAttemptAt = Date.now();
  void subscribeToOfferHints(driverId, () => {
    void useDriverStore.getState().pollDispatchOffer();
  }).then((errorMessage) => {
    if (errorMessage) {
      if (__DEV__) console.warn('[driverStore] Offer hints unavailable, polling only:', errorMessage);
      return;
    }
    // Went offline while joining: leave again.
    if (!useDriverStore.getState().isOnline) unsubscribeFromOfferHints();
  });
}

/** An incoming request's pickup distance is only re-published when it moves by at least this much (km) — GPS jitter shouldn't rebuild the list. */
const REQUEST_DISTANCE_EPSILON_KM = 0.05;

function stopRequestTimers() {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
  if (expiryInterval) {
    clearInterval(expiryInterval);
    expiryInterval = null;
  }
}

/** Drops expired requests. Writes state only when something actually expired, so the 1s tick doesn't wake subscribers. */
function expireRequests() {
  useDriverStore.setState((state) => {
    if (state.incomingRequests.length === 0) return state;
    const now = new Date();
    const live = state.incomingRequests.filter((r) => r.expiresAt > now);
    return live.length === state.incomingRequests.length ? state : { incomingRequests: live };
  });
}

function startRequestTimers() {
  stopRequestTimers();
  pollInterval = setInterval(() => {
    const hintsJoined = isSubscribedToOfferHints();
    if (!hintsJoined && Date.now() - lastOfferHintAttemptAt >= OFFER_HINT_RETRY_MS) attachOfferHints();
    // Hints joined and nothing on screen: the slower safety-net cadence is
    // enough. With an offer showing, keep checking it at full speed.
    const relaxed = hintsJoined && useDriverStore.getState().incomingRequests.length === 0;
    if (relaxed && Date.now() - lastOfferPollAt < OFFER_POLL_WITH_REALTIME_MS) return;
    void useDriverStore.getState().pollDispatchOffer();
  }, OFFER_POLL_MS);
  expiryInterval = setInterval(expireRequests, 1000);
}

/** Pauses the poll/expiry timers while the app is backgrounded and resumes (with an immediate poll) on return. Only watches while the driver is online. */
function watchAppState() {
  if (appStateSubscription) return;
  appStateSubscription = AppState.addEventListener('change', (next) => {
    if (!useDriverStore.getState().isOnline) return;
    if (next === 'active') {
      // The 1s expiry tick was paused while backgrounded: drop anything that
      // ran out meanwhile before the card can be tapped.
      expireRequests();
      startRequestTimers();
      startLocationPublisher();
      attachOfferHints();
      void useDriverStore.getState().pollDispatchOffer();
    } else {
      // Backgrounded: stop publishing so the location ages out server-side
      // and the driver isn't offered rides they can't see.
      stopRequestTimers();
      stopLocationPublisher();
    }
  });
}

function stopWatchingAppState() {
  appStateSubscription?.remove();
  appStateSubscription = null;
}

// ---------------------------------------------------------------------------
// Dispatch location publisher (online, no active order).
//
// Persists the online driver's position (drivers.current_lat/lng) so the
// server can find nearby drivers. It owns no GPS subscription: it reads
// currentLocation, which the screens already bridge from the
// NavigationEngine's GPSManager through updateLocation(). The server clears
// the location when the driver goes offline.
//
// Adaptive policy (Audit 66): publish immediately on transition to online
// (see startLocationPublisher()'s first call), then while idle only on
// whichever comes first --
//   - a stationary heartbeat, every LOCATION_HEARTBEAT_MS, so a driver who
//     hasn't moved still looks fresh to dispatch; or
//   - meaningful movement (>= LOCATION_MIN_MOVE_KM) since the last publish,
//     rate-limited to once per LOCATION_MOVE_MIN_INTERVAL_MS so fast
//     continuous driving can't flood the endpoint.
// The single heartbeatDue/movedEnough check below means a heartbeat and a
// movement trigger that land on the same tick still produce exactly one
// publish, never two.
//
// This must stay paired with driver_location_max_age() (the
// 20261213170000 migration raises it to 360 s): dispatch treats anything
// older than that as stale, and the longest a correctly-publishing driver
// can go without publishing is LOCATION_HEARTBEAT_MS (300 s). Lowering the
// heartbeat further is always safe; raising it again requires raising the
// server-side window to match, or stationary online drivers silently stop
// being dispatchable.
// ---------------------------------------------------------------------------

/** How often the publisher checks whether a write is due. */
const LOCATION_PUBLISH_TICK_MS = 8000;
/** Re-publish an unchanged position this often while stationary, so the driver still looks fresh to dispatch. Paired with driver_location_max_age() (360 s) -- see the migration note above. */
const LOCATION_HEARTBEAT_MS = 5 * 60 * 1000;
/** Publish early when the driver has moved at least this far (km) since the last stored fix. */
const LOCATION_MIN_MOVE_KM = 0.075;
/** While moving, never publish more often than this, even if the movement threshold keeps being crossed. */
const LOCATION_MOVE_MIN_INTERVAL_MS = 60 * 1000;
/** A GPS fix older than this is not published (the device stopped reporting). */
const LOCATION_MAX_FIX_AGE_MS = 30000;
/** Upper bound for the backoff after consecutive failures. */
const LOCATION_MAX_BACKOFF_MS = 60000;

let locationPublishInterval: ReturnType<typeof setInterval> | null = null;
let isPublishingLocation = false;
// Device time of the newest GPS fix handed to updateLocation(). Sent with each
// publish so the server can drop out-of-order writes.
let lastFixAt: Date | null = null;
let lastPublished: { latitude: number; longitude: number; at: number } | null = null;
let consecutivePublishFailures = 0;
let nextPublishAttemptAt = 0;

async function publishDriverLocation() {
  const { isOnline, currentLocation, currentTrip } = useDriverStore.getState();
  // On a trip the driver isn't dispatch-eligible: no position writes, however
  // the publisher got (re)started (go-online, foreground resume).
  if (!isOnline || currentTrip || !currentLocation || !lastFixAt || isPublishingLocation) return;

  const now = Date.now();
  if (now < nextPublishAttemptAt) return;
  // GPS has gone quiet: don't keep re-stamping an old position as fresh --
  // let it age out server-side until a new fix arrives.
  if (now - lastFixAt.getTime() > LOCATION_MAX_FIX_AGE_MS) return;

  const sinceLastPublish = lastPublished ? now - lastPublished.at : Infinity;
  const movedKm = lastPublished
    ? calculateDistanceKm(lastPublished.latitude, lastPublished.longitude, currentLocation.latitude, currentLocation.longitude)
    : Infinity;
  const heartbeatDue = sinceLastPublish >= LOCATION_HEARTBEAT_MS;
  const movementDue = movedKm >= LOCATION_MIN_MOVE_KM && sinceLastPublish >= LOCATION_MOVE_MIN_INTERVAL_MS;
  if (!heartbeatDue && !movementDue) return;

  // Snapshot before the await: a newer fix arriving mid-request is picked up
  // by the next tick, never overwritten by this one.
  const fix = { ...currentLocation };
  const capturedAt = lastFixAt;

  isPublishingLocation = true;
  try {
    const { result, errorMessage } = await updateDriverLocation(fix.latitude, fix.longitude, capturedAt);

    if (errorMessage) {
      // Network/server failure: back off 8 s, 16 s, 32 s ... up to 60 s, then
      // carry on from the next tick. The newest fix is always the one retried.
      consecutivePublishFailures += 1;
      nextPublishAttemptAt =
        Date.now() + Math.min(LOCATION_PUBLISH_TICK_MS * 2 ** consecutivePublishFailures, LOCATION_MAX_BACKOFF_MS);
      if (__DEV__) console.warn('[driverStore] Location publish failed:', errorMessage);
      return;
    }

    consecutivePublishFailures = 0;
    nextPublishAttemptAt = 0;

    if (result === 'OK' || result === 'STALE') {
      lastPublished = { ...fix, at: Date.now() };
    } else if (result === 'NOT_APPROVED' || result === 'NOT_DRIVER') {
      // Not something a retry can fix -- stop until the next goOnline().
      stopLocationPublisher();
    } else if (__DEV__) {
      // NOT_ONLINE (server already sees this driver offline) or INVALID fix.
      console.warn('[driverStore] Location publish rejected:', result);
    }
  } finally {
    isPublishingLocation = false;
  }
}

function startLocationPublisher() {
  stopLocationPublisher();
  lastPublished = null;
  consecutivePublishFailures = 0;
  nextPublishAttemptAt = 0;
  locationPublishInterval = setInterval(() => {
    void publishDriverLocation();
  }, LOCATION_PUBLISH_TICK_MS);
  void publishDriverLocation();
}

function stopLocationPublisher() {
  if (locationPublishInterval) {
    clearInterval(locationPublishInterval);
    locationPublishInterval = null;
  }
}

// ---------------------------------------------------------------------------
// Assigned-order watcher.
//
// While the driver has an active trip, re-reads the order every
// ACTIVE_ORDER_CHECK_MS. If the customer cancelled, or the order is no longer
// this driver's (e.g. their cancellation went through but the response was
// lost), the trip is ended locally and tripEndedNotice tells the screen why.
// A failed request never ends a trip.
// ---------------------------------------------------------------------------
const ACTIVE_ORDER_CHECK_MS = 8000;
let activeOrderInterval: ReturnType<typeof setInterval> | null = null;
let activeOrderAppStateSub: NativeEventSubscription | null = null;
let isCheckingActiveOrder = false;
// Set while a driver cancellation is being sent, so repeated taps never send
// a second request.
let isCancellingTrip = false;
// The order this driver last tried to cancel, so the watcher can tell "your
// cancellation went through" apart from "taken away from you".
let lastCancelAttemptOrderId: string | null = null;
// Guards restoreActiveTrip() against overlapping calls (e.g. a remount).
let isRestoringTrip = false;
// Set while completeTrip() is sending, so the watcher never mistakes this
// driver's own completion for "completed elsewhere".
let isCompletingTrip = false;

// Active-trip recovery retries. restoreActiveTrip() records the driver it
// ran for; a failed lookup (network) is retried with backoff, and every
// return to the foreground re-checks while no trip is tracked locally -- so a
// trip is never lost just because the first lookup after a restart failed.
const RESTORE_RETRY_MIN_MS = 5000;
const RESTORE_RETRY_MAX_MS = 60000;
let restoreDriverId: string | null = null;
let restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
let restoreRetryDelayMs = RESTORE_RETRY_MIN_MS;
let restoreResumeSub: NativeEventSubscription | null = null;

function clearRestoreRetry() {
  if (restoreRetryTimer) {
    clearTimeout(restoreRetryTimer);
    restoreRetryTimer = null;
  }
}

function scheduleRestoreRetry() {
  if (restoreRetryTimer || !restoreDriverId) return;
  const driverId = restoreDriverId;
  restoreRetryTimer = setTimeout(() => {
    restoreRetryTimer = null;
    void useDriverStore.getState().restoreActiveTrip(driverId);
  }, restoreRetryDelayMs);
  restoreRetryDelayMs = Math.min(restoreRetryDelayMs * 2, RESTORE_RETRY_MAX_MS);
}

function ensureRestoreResumeWatch() {
  if (restoreResumeSub) return;
  restoreResumeSub = AppState.addEventListener('change', (next) => {
    if (next !== 'active' || !restoreDriverId) return;
    // A tracked trip is re-verified by the active-order watcher instead.
    if (useDriverStore.getState().currentTrip) return;
    void useDriverStore.getState().restoreActiveTrip(restoreDriverId);
  });
}

function stopRestoreWatch() {
  clearRestoreRetry();
  restoreResumeSub?.remove();
  restoreResumeSub = null;
  restoreDriverId = null;
  restoreRetryDelayMs = RESTORE_RETRY_MIN_MS;
}

/**
 * Brings the local trip forward to steps the server already recorded (e.g.
 * arrival or trip start confirmed by the server, but the response was lost to
 * a dropped connection). Forward-only: the app only advances a step after the
 * server confirmed it, so the server is never behind the app.
 */
function catchUpTripProgress(result: AssignedOrderState) {
  const { currentTrip, tripStatus } = useDriverStore.getState();
  if (!currentTrip) return;
  const beforeTrip = tripStatus === 'navigating_to_pickup' || tripStatus === 'arrived' || tripStatus === 'waiting';

  if (result.status === 'in_progress' && beforeTrip) {
    recordDriverJob(currentTrip, 'in_progress');
    useDriverStore.setState({
      tripStatus: 'in_progress',
      tripStartTime: result.tripStartedAt ? new Date(result.tripStartedAt) : new Date(),
      waitingStartTime: null,
    });
  } else if (result.status === 'accepted' && result.driverArrivedAt && tripStatus === 'navigating_to_pickup') {
    useDriverStore.setState({ tripStatus: 'arrived', waitingStartTime: new Date(result.driverArrivedAt) });
  }

  if (result.dropoffArrivedAt && !useDriverStore.getState().currentTrip?.dropoffArrivedAt) {
    const trip = useDriverStore.getState().currentTrip;
    if (trip) useDriverStore.setState({ currentTrip: { ...trip, dropoffArrivedAt: result.dropoffArrivedAt } });
  }
}

function stopActiveOrderWatch() {
  if (activeOrderInterval) {
    clearInterval(activeOrderInterval);
    activeOrderInterval = null;
  }
  activeOrderAppStateSub?.remove();
  activeOrderAppStateSub = null;
}

async function checkActiveOrder() {
  const { currentTrip, tripStatus } = useDriverStore.getState();
  if (!currentTrip || tripStatus === 'completed' || isCheckingActiveOrder || isCancellingTrip) return;

  isCheckingActiveOrder = true;
  try {
    const result = await fetchAssignedOrderStatus(currentTrip.id);
    const current = useDriverStore.getState();
    if (!result || current.currentTrip?.id !== currentTrip.id || current.tripStatus === 'completed') return;

    switch (result.status) {
      case 'accepted':
      case 'in_progress':
        catchUpTripProgress(result);
        return;
      case 'completed':
        // Completed server-side, but this app never got the confirmation
        // (e.g. the response was lost): don't leave a finished trip on screen.
        if (!isCompletingTrip) endCurrentTrip('trip_completed');
        return;
      default: {
        // cancelled, expired, back in dispatch ('pending') or reassigned.
        const notice: TripEndedNotice =
          result.status === 'cancelled' && result.cancelledBy === 'customer'
            ? 'customer_cancelled'
            : lastCancelAttemptOrderId === currentTrip.id
              ? 'cancel_confirmed'
              : 'order_unavailable';
        endCurrentTrip(notice);
      }
    }
  } finally {
    isCheckingActiveOrder = false;
  }
}

function startActiveOrderWatch() {
  stopActiveOrderWatch();
  activeOrderInterval = setInterval(() => {
    void checkActiveOrder();
  }, ACTIVE_ORDER_CHECK_MS);
  // The order may have been cancelled or reassigned while backgrounded:
  // re-check at once on return instead of waiting for the next tick, so a
  // dead trip never sits on screen with Start Pickup / Arrived actions.
  activeOrderAppStateSub = AppState.addEventListener('change', (next) => {
    if (next === 'active') void checkActiveOrder();
  });
}

/**
 * Clears the active trip after it ended without completing (driver or
 * customer cancellation) and immediately looks for a new offer, so the
 * driver is available again straight away.
 */
function endCurrentTrip(notice: TripEndedNotice | null) {
  // Every caller got here from a backend answer (status read, or the
  // cancel RPC) saying the job is over for this driver.
  const endedOrderId = useDriverStore.getState().currentTrip?.id;
  if (endedOrderId) clearDriverJob(endedOrderId, notice === 'trip_completed' ? 'completed' : 'not_assigned');
  stopActiveOrderWatch();
  lastCancelAttemptOrderId = null;
  useDriverStore.setState({
    currentTrip: null,
    tripStatus: 'idle',
    tripStartTime: null,
    waitingStartTime: null,
    waitingDuration: 0,
    startTripRetry: null,
    tripEndedNotice: notice,
    recoveredTripStatus: null,
  });
  // The driver is dispatch-eligible again -- resume publishing to
  // drivers.current_lat/lng (paused in acceptRequest()/restoreActiveTrip()
  // while on a trip), so the very next sweep can find them. A no-op if
  // somehow already offline.
  if (useDriverStore.getState().isOnline) startLocationPublisher();
  void useDriverStore.getState().pollDispatchOffer();
}

// ---------------------------------------------------------------------------
// Local trip recovery (src/lib/tripRecovery.ts): the driver's record says
// which job this device accepted (or was accepting). The backend stays the
// authority -- every write below follows a backend answer, and the record is
// only cleared once the backend confirmed the job is over for this driver.
// ---------------------------------------------------------------------------

const toRecoveryOrderType = (orderType: IncomingRequest['orderType']) => (orderType === 'delivery' ? 'delivery' : 'taxi');

/** Records a backend-confirmed step of the driver's active job (recreating the record if it was lost). */
function recordDriverJob(trip: Pick<IncomingRequest, 'id' | 'orderType'>, status: 'accepted' | 'in_progress') {
  const scope = driverRecoveryScope();
  if (!scope) return;
  void tripRecovery
    .save(
      scope,
      { orderType: toRecoveryOrderType(trip.orderType), orderId: trip.id, localState: 'active', backendStatus: status, verified: true },
      { replace: true }
    )
    .then((result) => noteRecoveryWrite(`driver ${status}`, result));
}

/** Clears the record once the backend confirmed the job is completed or no longer this driver's. */
function clearDriverJob(orderId: string, verified: 'completed' | 'not_assigned') {
  const scope = driverRecoveryScope();
  if (!scope) return;
  void tripRecovery.clearVerified(scope, { orderId }, verified).then((result) => noteRecoveryWrite('driver job ended', result));
}

/**
 * Settles an acceptance whose outcome is unknown (no answer, or a refusal a
 * lost earlier reply could explain) by reading the order itself: assigned
 * to this driver -> the trip is put back; anything else -> the intent is
 * dropped; no answer -> kept for the next restore.
 */
async function settleAcceptIntent(orderId: string) {
  const scope = driverRecoveryScope();
  if (!scope) return;
  const result = await fetchAssignedOrderStatus(orderId);
  if (!result) return;
  if (result.status === 'accepted' || result.status === 'in_progress') {
    const driverId = useUserStore.getState().driverAccount?.id;
    if (driverId) await useDriverStore.getState().restoreActiveTrip(driverId);
    return;
  }
  noteRecoveryWrite('driver accept not applied', await tripRecovery.discardIntent(scope, { orderId }));
}

/**
 * restoreActiveTrip() verified the recorded order is not an active job of
 * this driver: an accept intent that never took is dropped; a job that
 * ended is cleared (with the backend's terminal status when it gave one).
 */
async function settleDriverRecordWithoutTrip(backendStatus?: string) {
  const scope = driverRecoveryScope();
  if (!scope || isAcceptingOffer) return; // an accept in flight settles its own record
  const record = await tripRecovery.get(scope);
  if (!record?.orderId) return;
  const status = toRecoveryStatus(backendStatus);
  const result =
    record.localState === 'accepting'
      ? await tripRecovery.discardIntent(scope, { orderId: record.orderId })
      : await tripRecovery.clearVerified(
          scope,
          { orderId: record.orderId },
          status && isTerminalBackendStatus(status) ? status : 'not_assigned'
        );
  noteRecoveryWrite('driver no active job', result);
}

/** Why the active trip ended without the driver completing it. */
export type TripEndedNotice = 'customer_cancelled' | 'cancel_confirmed' | 'order_unavailable' | 'trip_completed';

export type TripRecoveryState = 'idle' | 'verifying' | 'reconnecting';

/** Outcome of restoreActiveTrip(): a trip was put back, there is none, the lookup failed (retried automatically), or the call was skipped. */
export type TripRestoreOutcome = 'restored' | 'none' | 'failed' | 'skipped';

/** The step a recovered trip must reopen at; the dashboard opens the matching screen and clears it. */
export type RecoveredTripStatus = 'navigating_to_pickup' | 'arrived' | 'in_progress';

/** Shown after the driver's own cancellation succeeded. */
export const TRIP_CANCELLED_MESSAGE =
  "Ride cancelled. 2Go is finding the customer another driver, and you're available for new requests.";

interface DriverState {
  // Online status
  isOnline: boolean;
  vehicleType: VehicleType | null;

  // Driver location (H3 spatial indexing)
  currentLocation: { latitude: number; longitude: number } | null;
  driverHex9: string | null;
  nearbyHexes: string[];

  // Stats
  stats: DriverStats;

  // The driver's current dispatch offer (0 or 1 entries -- the server offers
  // one order at a time).
  incomingRequests: IncomingRequest[];
  // True only for the initial offer fetch made in goOnline(),
  // not the recurring background poll — lets the UI show a loading skeleton
  // for the first load without flickering on every poll tick.
  isRequestsLoading: boolean;

  // Active trip state
  currentTrip: IncomingRequest | null;
  tripStatus: 'idle' | 'navigating_to_pickup' | 'arrived' | 'waiting' | 'in_progress' | 'completed';
  tripStartTime: Date | null;
  waitingStartTime: Date | null;
  waitingDuration: number; // In seconds
  // Set by completeTrip() on success, read by the trip-summary screen, and
  // cleared by finishTrip() when the driver returns home.
  lastTripSummary: TripSummary | null;
  // Set while beginTrip() is retrying a transient InsForge failure (see
  // withRetry), read by navigation.tsx to show "Retrying... Attempt N of M"
  // instead of the generic failure alert. Always null outside of a retry.
  startTripRetry: { attempt: number; maxAttempts: number } | null;
  // Set when the trip ended without completing because of something the
  // driver didn't do on this screen (customer cancelled, order reassigned).
  // The dashboard shows it once and clears it.
  tripEndedNotice: TripEndedNotice | null;

  // Actions
  goOnline: (driverId: string, vehicleType: VehicleType) => Promise<boolean>;
  goOffline: (driverId: string) => Promise<boolean>;
  updateLocation: (latitude: number, longitude: number) => void;
  updateStats: (stats: Partial<DriverStats>) => void;
  /** Refreshes stats.averageRating/totalRatings/acceptanceRate/eligibleOfferCount from the backend. */
  fetchPerformanceStats: () => Promise<void>;

  /**
   * Once per app session: if this app is not online and has no active trip,
   * makes sure drivers.driver_status is 'offline' too. The app always starts
   * offline, but the server keeps whatever it had when the app was last
   * killed -- left 'online', dispatch would keep offering this driver rides
   * they cannot see.
   */
  syncOfflineStatus: (driverId: string) => Promise<void>;

  // Request actions
  pollDispatchOffer: () => Promise<void>;
  declineRequest: (id: string) => void;
  acceptRequest: (id: string) => Promise<{ trip: IncomingRequest | null; errorMessage: string | null }>;

  // Trip actions
  setTripStatus: (status: DriverState['tripStatus']) => void;
  confirmArrival: () => Promise<boolean>;
  /**
   * Confirms arrival at drop-off for the current trip -- a new step between
   * "in progress" and completion, distinct from completeTrip(). Status
   * stays 'in_progress'; only currentTrip.dropoffArrivedAt is set. Returns
   * false on failure so the screen can surface an error and retry.
   */
  confirmDropoffArrival: () => Promise<boolean>;
  startTrip: () => void;
  beginTrip: () => Promise<boolean>;
  completeTrip: (receiptData: TripCompletionInput) => Promise<boolean>;
  finishTrip: () => void;
  /**
   * Cancels the accepted ride (before the trip starts) with a required
   * reason. `removed` is true when the trip is no longer this driver's and
   * has been cleared; `message` is what to show the driver either way.
   */
  cancelCurrentTrip: (reason: DriverCancellationReason) => Promise<{ removed: boolean; message: string }>;
  clearTripEndedNotice: () => void;
  /**
   * Set when restoreActiveTrip() put a backend trip back: the step whose
   * screen must be opened. The dashboard opens it (walking the navigation
   * engine to the matching mode) and clears it with clearRecoveredTrip().
   */
  recoveredTripStatus: RecoveredTripStatus | null;
  clearRecoveredTrip: () => void;
  /**
   * Local trip recovery progress for a trip this device recorded:
   * 'verifying' while the one backend check runs, 'reconnecting' when it
   * couldn't reach the backend (the record is kept and the check retried
   * with backoff), 'idle' otherwise.
   */
  tripRecoveryState: TripRecoveryState;
  /** Re-runs a failed recovery check now (the dashboard's "Try again"). */
  retryTripRecovery: () => void;
  /**
   * Resumes the trip this driver is still assigned to on the server (app
   * started, restarted, resumed or reconnected). Local first: with a
   * recovery record, ONE read of that order decides; without one, nothing
   * is queried -- except once per device (see isRecoveryDeviceChecked) or
   * when `fullLookup` is asked for (going online). The backend is the only
   * authority: an order counts only while it is 'accepted' or 'in_progress'
   * and assigned to this driver, whatever the driver's online status. A
   * failed check is retried with backoff and on every return to the
   * foreground. Never touches an existing local trip and never creates an
   * order or a dispatch request.
   */
  restoreActiveTrip: (driverId: string, options?: { fullLookup?: boolean }) => Promise<TripRestoreOutcome>;
  resetDriver: () => void;
  rateCustomer: (
    orderId: string,
    customerId: string,
    rating: number,
    categories: { punctuality?: number; communication?: number; payment?: number }
  ) => Promise<void>;
}

// Real defaults until fetchPerformanceStats() loads the driver's actual
// rating/acceptance-rate data (Report 45) -- never a placeholder number.
const defaultStats: DriverStats = {
  averageRating: null,
  totalRatings: 0,
  acceptanceRate: null,
  eligibleOfferCount: 0,
};

function toIncomingRequest(
  offer: DispatchOfferPayload,
  currentLocation: { latitude: number; longitude: number } | null
): IncomingRequest {
  const pickupLat = offer.pickup_lat ?? 0;
  const pickupLng = offer.pickup_lng ?? 0;

  return {
    id: offer.order_id,
    offerId: offer.offer_id,
    pickup: {
      latitude: pickupLat,
      longitude: pickupLng,
      address: offer.pickup_address ?? '',
    },
    destination: {
      latitude: offer.dropoff_lat ?? 0,
      longitude: offer.dropoff_lng ?? 0,
      address: offer.dropoff_address ?? '',
    },
    estimatedFare: Number(offer.fare_amount) || 0,
    distance: currentLocation
      ? calculateDistanceKm(currentLocation.latitude, currentLocation.longitude, pickupLat, pickupLng)
      : Number(offer.pickup_distance_km) || 0,
    orderType: offer.order_type,
    vehicleType: offer.vehicle_type,
    paymentMethod: offer.payment_method as IncomingRequest['paymentMethod'],
    tripDistanceKm: offer.trip_distance_km != null ? Number(offer.trip_distance_km) : null,
    tripDurationMinutes: offer.trip_duration_minutes != null ? Number(offer.trip_duration_minutes) : null,
    packageDescription: offer.package_description,
    // Only the first name and rating are shared before acceptance; the full
    // customer record is loaded after accept (fetchOrderCustomer).
    customerName: offer.customer_first_name ?? 'Customer',
    customerRating: Number(offer.customer_rating) || 0,
    // Server-computed remaining time, so a skewed device clock doesn't
    // shorten or stretch the countdown.
    expiresAt: new Date(Date.now() + Math.max(0, offer.seconds_remaining) * 1000),
  };
}

export const useDriverStore = create<DriverState>((set, get) => ({
  // Initial state
  isOnline: false,
  vehicleType: null,
  currentLocation: null,
  driverHex9: null,
  nearbyHexes: [],
  stats: defaultStats,
  incomingRequests: [],
  isRequestsLoading: false,

  // Trip state
  currentTrip: null,
  tripStatus: 'idle',
  tripStartTime: null,
  waitingStartTime: null,
  waitingDuration: 0,
  lastTripSummary: null,
  startTripRetry: null,
  tripEndedNotice: null,
  recoveredTripStatus: null,
  tripRecoveryState: 'idle',

  // Online status actions. Slide right -> go online: persists driver_status
  // to InsForge first and only flips isOnline (the slider's visual state) on
  // a successful response, so a failed write leaves the thumb where it was.
  goOnline: async (driverId, vehicleType) => {
    // Defensive guard: mirrors the check authStore.hydrate / Login / Otp /
    // Signup rely on elsewhere — don't let a driver go online before their
    // session is actually ready.
    const { hydrated, authed } = useAuthStore.getState();
    if (!hydrated || !authed) {
      console.error('Failed to go online: auth session not ready.');
      return false;
    }

    // Never let the startup offline sync land after this online write: wait
    // for one already running, and stop one from starting from here on.
    offlineSyncedForDriverId = driverId;
    if (offlineSyncPromise) await offlineSyncPromise;

    const errorMessage = await setDriverStatus(driverId, 'online');
    if (errorMessage) {
      console.error('Failed to go online:', errorMessage);
      return false;
    }

    resetOfferTracking();
    set({ isOnline: true, vehicleType, incomingRequests: [], isRequestsLoading: true });

    // Dispatch only excludes a driver who is already on a job, so going
    // online with a job this device has no record of (accepted on another
    // phone) would silently get no offers. One check, only when nothing is
    // tracked here -- not repeated while online.
    if (!get().currentTrip) void get().restoreActiveTrip(driverId, { fullLookup: true });

    offerHintDriverId = driverId;
    attachOfferHints();
    await get().pollDispatchOffer();
    set({ isRequestsLoading: false });

    startRequestTimers();
    startLocationPublisher();
    watchAppState();

    return true;
  },

  // Slide left -> go offline: persists driver_status first, same
  // confirm-before-UI-change contract as goOnline, then tears down the
  // pending-orders poll and expiry timer.
  goOffline: async (driverId) => {
    try {
      const errorMessage = await setDriverStatus(driverId, 'offline');
      if (errorMessage) {
        console.error('Failed to go offline:', errorMessage);
        return false;
      }

      // The server already cleared this driver's location when driver_status
      // went offline; just stop publishing.
      // An accepted trip (currentTrip) is deliberately left alone: going
      // offline only stops new offers.
      stopRequestTimers();
      stopLocationPublisher();
      stopWatchingAppState();
      offerHintDriverId = null;
      unsubscribeFromOfferHints();
      resetOfferTracking();
      set({ isOnline: false, vehicleType: null, incomingRequests: [], isRequestsLoading: false });

      return true;
    } catch (error) {
      console.error('Failed to go offline:', error)
      // do not rethrow — caller should not crash
      return false;
    }
  },

  // Update driver location and calculate hex9. Also keeps incoming requests'
  // pickup distance current as the driver moves.
  updateLocation: (latitude: number, longitude: number) => {
    lastFixAt = new Date();
    set((state) => {
      // The hex ring only changes when the driver crosses into a new hex9
      // cell, so reuse it (same array identity) for every other fix.
      const driverHex9 = getHex9(latitude, longitude);
      const hexChanged = driverHex9 !== state.driverHex9;

      // Keep each request object (and the list itself) as-is unless its
      // pickup distance really moved — avoids rebuilding incomingRequests on
      // every GPS update.
      let requestsChanged = false;
      const incomingRequests = state.incomingRequests.map((r) => {
        const distance = calculateDistanceKm(latitude, longitude, r.pickup.latitude, r.pickup.longitude);
        if (Math.abs(distance - r.distance) < REQUEST_DISTANCE_EPSILON_KM) return r;
        requestsChanged = true;
        return { ...r, distance };
      });

      return {
        currentLocation: { latitude, longitude },
        driverHex9,
        nearbyHexes: hexChanged ? getNearbyHexes(driverHex9, NEARBY_HEX_RING) : state.nearbyHexes,
        ...(requestsChanged ? { incomingRequests } : null),
      };
    });
  },

  // Stats actions
  updateStats: (stats) => set((state) => ({
    stats: { ...state.stats, ...stats },
  })),

  // Refreshes real average rating / acceptance-rate data (Report 45) --
  // called from the dashboard and wallet screens on focus, not from the
  // ride-request flow, so it never touches the protected accept/decline path.
  fetchPerformanceStats: async () => {
    const perf = await fetchDriverPerformanceStats();
    if (!perf) return;
    set((state) => ({
      stats: {
        ...state.stats,
        averageRating: perf.averageRating,
        totalRatings: perf.totalRatings,
        acceptanceRate: perf.acceptanceRate,
        eligibleOfferCount: perf.eligibleOfferCount,
      },
    }));
  },

  // Polled every OFFER_POLL_MS while online (see goOnline). The server offers
  // this driver at most one order at a time; the list mirrors that offer.
  // An unchanged offer keeps its existing object (and countdown), a new one
  // replaces it, and no offer clears the list (taken, cancelled, expired).
  syncOfflineStatus: async (driverId) => {
    if (offlineSyncedForDriverId === driverId || offlineSyncPromise) return;
    const { isOnline, currentTrip } = get();
    if (isOnline || currentTrip) return;

    offlineSyncedForDriverId = driverId;
    offlineSyncPromise = (async () => {
      // Best effort: a failure only means the server catches up on the next
      // toggle. The release_dispatch_offers_when_unavailable trigger closes
      // any offer still open for this driver.
      const errorMessage = await setDriverStatus(driverId, 'offline');
      if (errorMessage && __DEV__) console.warn('[driverStore] Offline status sync failed:', errorMessage);
    })();
    try {
      await offlineSyncPromise;
    } finally {
      offlineSyncPromise = null;
    }
  },

  pollDispatchOffer: async () => {
    const { isOnline, currentTrip } = get();
    // No offers while offline or already on a trip, and never overlap two
    // polls if the network is slower than the interval -- but a request made
    // meanwhile (e.g. a realtime hint for a brand-new offer) is not dropped:
    // one more read runs right after this one.
    if (!isOnline || currentTrip) return;
    if (isPollingOffer) {
      pollRequestedDuringFlight = true;
      return;
    }

    isPollingOffer = true;
    pollRequestedDuringFlight = false;
    lastOfferPollAt = Date.now();
    const generation = offerGeneration;
    let offer: Awaited<ReturnType<typeof fetchCurrentOffer>>;
    try {
      offer = await fetchCurrentOffer();
    } finally {
      isPollingOffer = false;
    }
    if (pollRequestedDuringFlight) {
      pollRequestedDuringFlight = false;
      void get().pollDispatchOffer();
    }

    // Something changed while the request was in flight (went offline or
    // online again, answered an offer): this result is stale.
    if (generation !== offerGeneration) return;
    // An offer the driver already answered, or one with no time left, is
    // never shown, even if the server hasn't caught up yet.
    if (offer && (answeredOfferIds.has(offer.offer_id) || offer.seconds_remaining <= 0)) offer = null;

    set((state) => {
      if (!state.isOnline || state.currentTrip) return state;
      if (!offer) return state.incomingRequests.length === 0 ? state : { incomingRequests: [] };
      const existing = state.incomingRequests.find((r) => r.offerId === offer.offer_id);
      if (existing && state.incomingRequests.length === 1) return state;
      if (!existing) {
        perfMark('offer', 'seen', `${OFFER_TTL_SECONDS - offer.seconds_remaining}s after the server made it (${isSubscribedToOfferHints() ? 'realtime on' : 'polling only'})`);
      }
      return { incomingRequests: [existing ?? toIncomingRequest(offer, state.currentLocation)] };
    });
  },

  // Decline hides the offer at once and tells the server, which immediately
  // offers the order to the next nearest driver. If the request fails, the
  // offer simply times out server-side and moves on the same way.
  declineRequest: (id) => {
    const request = get().incomingRequests.find((r) => r.id === id);
    if (request) {
      answeredOfferIds.add(request.offerId);
      offerGeneration += 1;
    }
    set((state) => ({
      incomingRequests: state.incomingRequests.filter((r) => r.id !== id),
    }));
    if (request) {
      void declineOffer(request.offerId).then(({ errorMessage }) => {
        if (errorMessage && __DEV__) console.warn('[driverStore] Decline failed:', errorMessage);
      });
    }
  },

  acceptRequest: async (id) => {
    const request = get().incomingRequests.find((r) => r.id === id);
    if (!request) return { trip: null, errorMessage: OFFER_ERROR_MESSAGES.ORDER_UNAVAILABLE };
    if (isAcceptingOffer) return { trip: null, errorMessage: null };

    // Ran out on screen (e.g. the expiry tick hadn't fired yet): drop it
    // without asking. The server times it out and moves the order on.
    if (request.expiresAt.getTime() <= Date.now()) {
      answeredOfferIds.add(request.offerId);
      set((state) => ({ incomingRequests: state.incomingRequests.filter((r) => r.id !== id) }));
      return { trip: null, errorMessage: OFFER_ERROR_MESSAGES.OFFER_EXPIRED };
    }

    isAcceptingOffer = true;
    // A poll already in flight must not overwrite the outcome below.
    offerGeneration += 1;
    let code: Awaited<ReturnType<typeof acceptOffer>>['code'];
    let errorMessage: string | null;
    const scope = driverRecoveryScope();
    try {
      // Crash protection: record the acceptance intent BEFORE the RPC, so if
      // the app dies after the server commits it, the next start knows which
      // order to check.
      if (scope) {
        noteRecoveryWrite(
          'driver accepting',
          await tripRecovery.save(
            scope,
            { orderType: toRecoveryOrderType(request.orderType), orderId: id, localState: 'accepting' },
            { replace: true }
          )
        );
      }
      perfStart('accept');
      ({ code, errorMessage } = await acceptOffer(request.offerId));
    } finally {
      isAcceptingOffer = false;
    }
    perfMark('accept', 'server_answered', code ?? 'network_error');
    if (errorMessage || code !== 'OK') {
      // Network failure: keep the card so the driver can retry while the
      // offer is still open. Any server answer means the offer is gone.
      if (!errorMessage) {
        answeredOfferIds.add(request.offerId);
        set((state) => ({
          incomingRequests: state.incomingRequests.filter((r) => r.id !== id),
        }));
      }
      // The acceptance may still have gone through when there was no answer
      // -- or when a refusal could be explained by an earlier attempt whose
      // reply was lost. Read the order once to settle it; a clear refusal
      // simply drops the intent.
      if (errorMessage || code === 'ORDER_UNAVAILABLE' || code === 'NOT_YOUR_OFFER') {
        void settleAcceptIntent(id);
      } else if (scope) {
        void tripRecovery.discardIntent(scope, { orderId: id }).then((result) => noteRecoveryWrite('driver accept refused', result));
      }
      if (errorMessage) return { trip: null, errorMessage: OFFER_NETWORK_ERROR_MESSAGE };
      const message =
        (code && code !== 'OK' && OFFER_ERROR_MESSAGES[code]) || OFFER_ERROR_MESSAGES.ORDER_UNAVAILABLE;
      return { trip: null, errorMessage: message };
    }

    set((state) => ({
      incomingRequests: state.incomingRequests.filter((r) => r.id !== id),
      currentTrip: request,
      tripStatus: 'navigating_to_pickup',
      tripEndedNotice: null,
    }));
    // The backend confirmed the assignment.
    recordDriverJob(request, 'accepted');
    startActiveOrderWatch();
    // dispatch_next()'s own candidate query already excludes any driver with
    // an order in ('accepted', 'in_progress') regardless of location, so
    // publishing to drivers.current_lat/lng for dispatch matching can never
    // affect anything while this trip is active -- live position tracking is
    // the separate orders-table telemetry path (useDriverTelemetryPing),
    // which is untouched. Resumed in finishTrip()/endCurrentTrip() once the
    // driver is dispatch-eligible again.
    stopLocationPublisher();

    fetchOrderCustomer(id).then((customer) => {
      if (!customer) return;
      const current = get();
      if (current.currentTrip?.id !== id) return;
      set({
        currentTrip: {
          ...current.currentTrip,
          customerName: customer.name,
          customerRating: customer.rating,
          customerId: customer.id,
        },
      });
    });

    // Recipient/courier details are only ever loaded after a successful
    // accept, never from the pre-accept offer -- RLS (see
    // fetchAssignedDeliveryDetails()) is what actually enforces this; this
    // call simply never happens earlier.
    if (request.orderType === 'delivery') {
      fetchAssignedDeliveryDetails(id).then((deliveryDetails) => {
        if (!deliveryDetails) return;
        const current = get();
        if (current.currentTrip?.id !== id) return;
        set({ currentTrip: { ...current.currentTrip, deliveryDetails } });
      });
    }

    return { trip: request, errorMessage: null };
  },

  // Trip management actions
  setTripStatus: (status) => set((state) => ({
    tripStatus: status,
    waitingStartTime: status === 'arrived' ? new Date() : state.waitingStartTime,
  })),

  // Slide to Arrived: persists driver_arrived_at (order stays 'accepted' --
  // see the migration note on drivers_update_active_orders for why) and
  // starts the local waiting-time counter. Returns false on failure so the
  // screen can surface an error and let the driver retry.
  confirmArrival: async () => {
    const { currentTrip } = get();
    if (!currentTrip) return false;

    const { errorMessage } = await markDriverArrived(currentTrip.id);
    if (errorMessage) {
      console.error('Failed to record arrival:', errorMessage);
      return false;
    }

    set({ tripStatus: 'arrived', waitingStartTime: new Date() });
    return true;
  },

  // Confirm arrival at drop-off: persists dropoff_arrived_at (status stays
  // 'in_progress', see markDriverArrivedDropoff()). Purely additive to
  // currentTrip -- tripStatus and every other field are untouched, so Taxi's
  // screens (which never read dropoffArrivedAt) are unaffected.
  confirmDropoffArrival: async () => {
    const { currentTrip } = get();
    if (!currentTrip) return false;

    const { errorMessage } = await markDriverArrivedDropoff(currentTrip.id);
    if (errorMessage) {
      console.error('Failed to record drop-off arrival:', errorMessage);
      return false;
    }

    set({ currentTrip: { ...currentTrip, dropoffArrivedAt: new Date().toISOString() } });
    return true;
  },

  startTrip: () => {
    const { waitingStartTime } = get();
    let duration = 0;
    if (waitingStartTime) {
      duration = Math.floor((new Date().getTime() - waitingStartTime.getTime()) / 1000);
    }

    set({
      tripStatus: 'in_progress',
      tripStartTime: new Date(),
      waitingStartTime: null,
      waitingDuration: duration,
    });
  },

  // Slide to Start Trip: persists status='in_progress' + trip_started_at.
  // Returns false on failure so the screen can surface an error and let the
  // driver retry instead of navigating into the trip screen on a stale order.
  //
  // The InsForge request itself is wrapped in withRetry (Phase 6.6A) --
  // audit_export/audit_04-08-26_07-37_insforge-start-trip-timeout.md found
  // the SDK's own 30s client timeout is never retried, so a single transient
  // network blip was a hard failure with no recovery. Only the request is
  // wrapped; the accepted->in_progress business logic below is unchanged and
  // NavigationStore still only transitions on a confirmed successful result.
  beginTrip: async () => {
    const { currentTrip, waitingStartTime } = get();
    if (!currentTrip) return false;

    set({ startTripRetry: null });
    const { errorMessage } = await withRetry(
      () => startOrderTrip(currentTrip.id),
      {
        label: 'Trip Start',
        isRetryable: (result) => isTransientFailureMessage(result.errorMessage),
        onRetry: ({ attempt, maxAttempts }) => set({ startTripRetry: { attempt, maxAttempts } }),
      }
    );
    set({ startTripRetry: null });

    if (errorMessage) {
      console.error('Failed to start trip:', errorMessage);
      return false;
    }
    recordDriverJob(currentTrip, 'in_progress');

    let duration = 0;
    if (waitingStartTime) {
      duration = Math.floor((new Date().getTime() - waitingStartTime.getTime()) / 1000);
    }

    set({
      tripStatus: 'in_progress',
      tripStartTime: new Date(),
      waitingStartTime: null,
      waitingDuration: duration,
    });
    return true;
  },

  // Slide to Complete Trip: persists status='completed' + the actual trip
  // facts (distance driven, waiting time, completion timestamp). The final
  // fare_amount, service_fee_amount, and driver_earnings are entirely
  // server-computed (see the trip-completion migration) -- this app never
  // calculates or sends a fare. currentTrip is deliberately left set on
  // success so the trip screen can navigate to the summary screen without
  // racing its own "no active trip" redirect -- finishTrip() clears it once
  // the driver leaves the summary.
  completeTrip: async (receiptData) => {
    const { currentTrip } = get();
    if (!currentTrip) return false;

    isCompletingTrip = true;
    let totals: Awaited<ReturnType<typeof completeOrderTrip>>['totals'] = null;
    let errorMessage: string | null = null;
    try {
      ({ totals, errorMessage } = await completeOrderTrip(
        currentTrip.id,
        receiptData.distance,
        receiptData.waitingDuration,
        receiptData.completedAt
      ));
    } finally {
      // Held until tripStatus is 'completed' below on success, so a watcher
      // check already in flight can't end the trip under the summary screen.
      if (errorMessage || !totals) isCompletingTrip = false;
    }
    if (errorMessage || !totals) {
      console.error('Failed to complete trip:', errorMessage);
      return false;
    }
    // The backend confirmed completion (it returned the final totals).
    clearDriverJob(currentTrip.id, 'completed');

    stopActiveOrderWatch();
    try {
      await useDriverWalletStore.getState().fetchWallet();
    } finally {
      isCompletingTrip = false;
    }

    set({
      tripStatus: 'completed',
      lastTripSummary: {
        tripId: currentTrip.id,
        customerName: receiptData.customerName,
        customerId: currentTrip.customerId ?? '',
        // The server-stamped distance (telemetry total whenever any was
        // recorded this trip), not the app's own local counter -- so a
        // restart mid-trip never leaves the receipt showing less than what
        // was actually driven and charged. See completeOrderTrip().
        distance: totals.distanceKm,
        duration: receiptData.duration,
        waitingDuration: receiptData.waitingDuration ?? 0,
        fareAmount: totals.fareAmount,
        serviceFeeAmount: totals.serviceFeeAmount,
        earnings: totals.earnings,
      },
    });
    return true;
  },

  finishTrip: () => {
    stopActiveOrderWatch();
    set({
      currentTrip: null,
      tripStatus: 'idle',
      tripStartTime: null,
      waitingStartTime: null,
      waitingDuration: 0,
      lastTripSummary: null,
      recoveredTripStatus: null,
    });
    // Dispatch-eligible again -- resume the drivers.current_lat/lng publisher
    // (see acceptRequest()). A no-op if somehow already offline.
    if (get().isOnline) startLocationPublisher();
  },

  // Records the driver's optional star rating of the customer (1-5,
  // skippable) and persists it to InsForge (rated_by='driver') -- a trigger
  // recomputes the customer's rating average. driverId is the driver's own
  // account id (not the trip/order id in orderId), matching the ratings
  // table's driver_id FK.
  rateCustomer: async (orderId, customerId, rating, categories) => {
    const driverId = useUserStore.getState().driverAccount?.id;
    if (!driverId) {
      console.error('Failed to submit driver rating: no driver account id.');
      return;
    }

    try {
      const errorMessage = await submitDriverRating(
        orderId,
        customerId,
        driverId,
        rating,
        categories
      );
      if (errorMessage) {
        console.error('Failed to submit driver rating:', errorMessage);
      }
    } catch (error) {
      console.error('Failed to submit driver rating:', error);
    }
  },

  // Driver cancels the accepted ride (before the trip starts). The server does
  // the whole cancel + hand-over to the next driver atomically and treats a
  // repeat as a no-op, so a network failure keeps the trip on screen and the
  // driver can simply try again.
  cancelCurrentTrip: async (reason) => {
    const { currentTrip } = get();
    if (!currentTrip) return { removed: true, message: TRIP_CANCELLED_MESSAGE };
    if (isCancellingTrip) return { removed: false, message: 'Your cancellation is already being sent.' };

    isCancellingTrip = true;
    lastCancelAttemptOrderId = currentTrip.id;
    try {
      const { code, errorMessage } = await cancelAcceptedOrder(currentTrip.id, reason);
      if (errorMessage || !code) {
        return { removed: false, message: OFFER_NETWORK_ERROR_MESSAGE };
      }

      switch (code) {
        case 'OK':
        case 'ALREADY_CANCELLED':
          endCurrentTrip(null);
          return { removed: true, message: TRIP_CANCELLED_MESSAGE };
        case 'ORDER_CANCELLED':
          endCurrentTrip(null);
          return { removed: true, message: 'The customer had already cancelled this ride.' };
        case 'NOT_YOUR_ORDER':
        case 'NOT_FOUND':
        case 'ORDER_CLOSED':
          endCurrentTrip(null);
          return { removed: true, message: 'This ride is no longer assigned to you.' };
        default:
          return {
            removed: false,
            message: DRIVER_CANCEL_ERROR_MESSAGES[code] ?? 'Could not cancel the ride. Please try again.',
          };
      }
    } finally {
      isCancellingTrip = false;
    }
  },

  clearTripEndedNotice: () => set({ tripEndedNotice: null }),

  clearRecoveredTrip: () => set({ recoveredTripStatus: null }),

  retryTripRecovery: () => {
    if (!restoreDriverId) return;
    clearRestoreRetry();
    restoreRetryDelayMs = RESTORE_RETRY_MIN_MS;
    void get().restoreActiveTrip(restoreDriverId);
  },

  restoreActiveTrip: async (driverId, options) => {
    if (restoreDriverId !== driverId) {
      // First call for this driver (or another driver logged in).
      clearRestoreRetry();
      restoreRetryDelayMs = RESTORE_RETRY_MIN_MS;
      restoreDriverId = driverId;
    }
    ensureRestoreResumeWatch();
    if (get().currentTrip || isRestoringTrip) return 'skipped';

    isRestoringTrip = true;
    let row: Awaited<ReturnType<typeof fetchMyActiveTrip>>['trip'];
    let recordedOrderId: string | null = null;
    let fullLookup = false;
    try {
      // Local first: this device's record names the one order to verify.
      const scope = driverRecoveryScope();
      const record = scope ? await tripRecovery.get(scope) : null;
      recordedOrderId = record?.orderId ?? null;
      // No record: no orders query at all -- except the one-off device
      // check (a trip accepted before this app version, or on another
      // phone, can't have a record here) and an explicit go-online check.
      fullLookup = !recordedOrderId && (options?.fullLookup === true || !(await isRecoveryDeviceChecked('driver')));
      if (!recordedOrderId && !fullLookup) {
        set({ tripRecoveryState: 'idle' });
        return 'none';
      }

      if (recordedOrderId) set({ tripRecoveryState: 'verifying' });
      const { trip, errorMessage } = recordedOrderId
        ? await fetchMyTripById(driverId, recordedOrderId)
        : await fetchMyActiveTrip(driverId);
      if (errorMessage) {
        // Never read as "no trip": the record is kept, the dashboard shows
        // the reconnecting state, and the check is retried with backoff
        // (5 s doubling to 60 s) and on every return to the foreground.
        if (__DEV__) console.warn('[driverStore] Active trip lookup failed:', errorMessage);
        if (recordedOrderId) set({ tripRecoveryState: 'reconnecting' });
        scheduleRestoreRetry();
        return 'failed';
      }
      row = trip;
      if (fullLookup) void markRecoveryDeviceChecked('driver');
    } finally {
      isRestoringTrip = false;
    }
    clearRestoreRetry();
    restoreRetryDelayMs = RESTORE_RETRY_MIN_MS;
    set({ tripRecoveryState: 'idle' });
    // Logged out, or a trip accepted while the lookup was in flight wins.
    if (restoreDriverId !== driverId || get().currentTrip) return 'skipped';
    if (!row || (row.status !== 'accepted' && row.status !== 'in_progress')) {
      // The backend confirmed the recorded job is over for this driver
      // (completed, cancelled, expired, back in dispatch or reassigned):
      // nothing is restored and the record is cleared.
      if (recordedOrderId) void settleDriverRecordWithoutTrip(row?.status);
      return 'none';
    }

    const pickupLat = row.pickup_lat ?? 0;
    const pickupLng = row.pickup_lng ?? 0;
    const { currentLocation } = get();
    const customer = row.customers;
    const restored: IncomingRequest = {
      id: row.id,
      // The offer was answered long ago; offerId is only used to accept or
      // decline, which no longer applies.
      offerId: '',
      pickup: { latitude: pickupLat, longitude: pickupLng, address: row.pickup_address ?? '' },
      destination: {
        latitude: row.dropoff_lat ?? 0,
        longitude: row.dropoff_lng ?? 0,
        address: row.dropoff_address ?? '',
      },
      estimatedFare: Number(row.fare_amount) || 0,
      distance: currentLocation
        ? calculateDistanceKm(currentLocation.latitude, currentLocation.longitude, pickupLat, pickupLng)
        : 0,
      customerName: customer
        ? `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim() || 'Customer'
        : 'Customer',
      customerRating: Number(customer?.rating) || 0,
      customerId: row.customer_id,
      orderType: row.order_type,
      expiresAt: new Date(),
      dropoffArrivedAt: row.dropoff_arrived_at,
      telemetryDistanceKm: Number(row.telemetry_distance_km) || 0,
      telemetryCheckpoint: row.last_telemetry_at
        ? {
            lat: row.last_telemetry_lat ?? 0,
            lng: row.last_telemetry_lng ?? 0,
            accuracyM: row.last_telemetry_accuracy_m,
            atMs: new Date(row.last_telemetry_at).getTime(),
          }
        : null,
    };

    // The step comes from the backend row only, never from anything kept
    // locally: in_progress -> trip screen; accepted + driver_arrived_at ->
    // waiting at pickup; accepted -> heading to pickup.
    const tripStatus: RecoveredTripStatus =
      row.status === 'in_progress' ? 'in_progress' : row.driver_arrived_at ? 'arrived' : 'navigating_to_pickup';

    // An assignment replaces any offer card still on screen.
    offerGeneration += 1;
    set({
      currentTrip: restored,
      tripStatus,
      recoveredTripStatus: tripStatus,
      incomingRequests: [],
      tripEndedNotice: null,
      startTripRetry: null,
      waitingStartTime: tripStatus === 'arrived' && row.driver_arrived_at ? new Date(row.driver_arrived_at) : null,
      tripStartTime: tripStatus === 'in_progress' ? new Date(row.trip_started_at ?? Date.now()) : null,
      waitingDuration: 0,
    });
    // The backend row is the truth: (re)write the record for it, replacing
    // any intent for a different order.
    recordDriverJob(restored, row.status === 'in_progress' ? 'in_progress' : 'accepted');
    startActiveOrderWatch();
    // Mirrors acceptRequest(): a driver restored straight into an active
    // trip is never dispatch-eligible, so the drivers.current_lat/lng
    // publisher must not run here either. Usually already stopped (isOnline
    // starts false after a restart, see the module header note below), but
    // harmless and correct if some future caller ever restores while online.
    stopLocationPublisher();

    if (restored.orderType === 'delivery') {
      fetchAssignedDeliveryDetails(restored.id).then((deliveryDetails) => {
        if (!deliveryDetails) return;
        const current = get();
        if (current.currentTrip?.id !== restored.id) return;
        set({ currentTrip: { ...current.currentTrip, deliveryDetails } });
      });
    }

    return 'restored';
  },

  resetDriver: () => {
    stopRequestTimers();
    stopLocationPublisher();
    stopWatchingAppState();
    stopActiveOrderWatch();
    stopRestoreWatch();
    offerHintDriverId = null;
    unsubscribeFromOfferHints();
    lastFixAt = null;
    lastCancelAttemptOrderId = null;
    resetOfferTracking();
    // A fresh login (same or another driver) gets its own startup sync.
    offlineSyncedForDriverId = null;
    set({
      isOnline: false,
      vehicleType: null,
      currentLocation: null,
      driverHex9: null,
      nearbyHexes: [],
      stats: defaultStats,
      incomingRequests: [],
      isRequestsLoading: false,
      currentTrip: null,
      tripStatus: 'idle',
      tripStartTime: null,
      waitingStartTime: null,
      waitingDuration: 0,
      lastTripSummary: null,
      startTripRetry: null,
      tripEndedNotice: null,
      recoveredTripStatus: null,
      tripRecoveryState: 'idle',
    });
    // The recovery record is kept: it belongs to this user (keyed by auth
    // id), so signing back in -- even after going offline -- recovers the trip.
  },
}));
