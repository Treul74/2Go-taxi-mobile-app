/**
 * OffRouteMonitor — decides when the Driver has really left the planned
 * route and a new route should be requested. Pure and stateless:
 * `updateOffRoute(state, input)` returns the next state and whether to
 * reroute now. NavigationProvider owns the state (a ref) and feeds it one
 * input per GPS fix; RouteProgressTracker performs the actual request.
 *
 * Rules:
 *  - Judged on the RAW GPS position (the caller computes `onRoute` from the
 *    raw fix against the detailed route path) — never the display position
 *    that has been matched onto the route.
 *  - Fixes with poor or unknown accuracy, and fixes while stationary,
 *    neither count towards nor reset the deviation counter.
 *  - `CONFIRM_FIXES` consecutive off-route fixes are required; a single
 *    on-route fix resets the counter (hysteresis against GPS spikes).
 *  - Only one request at a time (in-flight guard, with a timeout so a hung
 *    request can't block rerouting forever), and at most one request per
 *    `COOLDOWN_MS`.
 *  - A new active route (a reroute landed, or a screen loaded the next leg)
 *    resets the counter.
 *
 * No imports, so it can be unit tested with `node --test` directly.
 */

/** Fixes less accurate than this (m) never count as on- or off-route. */
export const MAX_ACCURACY_FOR_OFF_ROUTE_M = 30;
/** Minimum off-route distance (m); grows with poorer accuracy (see `offRouteThresholdMeters`). */
export const MIN_OFF_ROUTE_DISTANCE_M = 35;
/** Direction tolerance (deg) for "still on route": a segment pointing more than this away from the course does not count, so driving the planned road the wrong way (after a U-turn) is off route. */
export const OFF_ROUTE_BEARING_TOLERANCE_DEG = 90;
/** Consecutive off-route fixes needed before rerouting. */
export const CONFIRM_FIXES = 3;
/** Minimum time between two reroute requests. */
export const COOLDOWN_MS = 10_000;
/** An in-flight request older than this is treated as lost. */
export const IN_FLIGHT_TIMEOUT_MS = 20_000;

/**
 * Off-route distance threshold for one fix: at least 35 m, or 2 × its
 * accuracy if larger, so a less precise fix has to be further away before
 * it counts.
 */
export function offRouteThresholdMeters(accuracyMeters: number | null | undefined): number {
  const accuracy = typeof accuracyMeters === 'number' && Number.isFinite(accuracyMeters) ? accuracyMeters : 0;
  return Math.max(MIN_OFF_ROUTE_DISTANCE_M, 2 * accuracy);
}

export interface OffRouteState {
  /** Route the counter refers to. */
  routeId: string | null;
  /** Consecutive off-route fixes on `routeId`. */
  offCount: number;
  /** When the outstanding request started, or null when none is in flight. */
  inFlightSinceMs: number | null;
  /** When the last request was started, for the cooldown. */
  lastRequestAtMs: number | null;
}

export const INITIAL_OFF_ROUTE_STATE: OffRouteState = {
  routeId: null,
  offCount: 0,
  inFlightSinceMs: null,
  lastRequestAtMs: null,
};

export interface OffRouteInput {
  routeId: string;
  /** Unix ms of the fix. */
  timestamp: number;
  accuracy?: number | null;
  /** CourseFilter's moving/stopped decision. */
  isMoving: boolean;
  /**
   * Whether the raw fix is still on the planned route: some route segment
   * lies within `offRouteThresholdMeters(accuracy)` and points the way the
   * driver is travelling.
   */
  onRoute: boolean;
}

export interface OffRouteDecision {
  state: OffRouteState;
  /** True exactly once per confirmed deviation: start a reroute request now. */
  reroute: boolean;
}

export function updateOffRoute(state: OffRouteState, input: OffRouteInput): OffRouteDecision {
  let next: OffRouteState = state;

  // A different active route starts a fresh count (keeps cooldown/in-flight).
  if (next.routeId !== input.routeId) {
    next = { ...next, routeId: input.routeId, offCount: 0 };
  }

  // A request that never came back must not block rerouting forever.
  if (next.inFlightSinceMs !== null && input.timestamp - next.inFlightSinceMs >= IN_FLIGHT_TIMEOUT_MS) {
    next = { ...next, inFlightSinceMs: null };
  }

  const accurate =
    typeof input.accuracy === 'number' && Number.isFinite(input.accuracy) && input.accuracy <= MAX_ACCURACY_FOR_OFF_ROUTE_M;
  if (!accurate || !input.isMoving) {
    // Unreliable or stationary: no evidence either way — hold the count.
    return { state: next, reroute: false };
  }

  if (input.onRoute) {
    return { state: next.offCount === 0 ? next : { ...next, offCount: 0 }, reroute: false };
  }

  next = { ...next, offCount: next.offCount + 1 };

  const inFlight = next.inFlightSinceMs !== null;
  const coolingDown = next.lastRequestAtMs !== null && input.timestamp - next.lastRequestAtMs < COOLDOWN_MS;
  if (next.offCount < CONFIRM_FIXES || inFlight || coolingDown) {
    return { state: next, reroute: false };
  }

  return {
    state: { ...next, inFlightSinceMs: input.timestamp, lastRequestAtMs: input.timestamp },
    reroute: true,
  };
}

/** Marks the outstanding request finished (success, failure or discarded). */
export function completeReroute(state: OffRouteState): OffRouteState {
  return state.inFlightSinceMs === null ? state : { ...state, inFlightSinceMs: null };
}

// ---------------------------------------------------------------------------
// Request bookkeeping — keeps the trip's destination and discards stale replies
// ---------------------------------------------------------------------------

interface Point {
  latitude: number;
  longitude: number;
}

/** Everything needed to request a reroute and later check its reply still applies. */
export interface RerouteRequest {
  /** The driver's raw GPS position — never the route-matched display position. */
  origin: Point;
  /** The active route's own destination — the trip's pickup or drop-off, unchanged. */
  destination: Point;
  /** Route being replaced. */
  routeId: string;
  /** Navigation mode (leg) the request was made in. */
  mode: string;
}

export function buildRerouteRequest(
  rawPosition: Point,
  route: { id: string; destination: Point },
  mode: string
): RerouteRequest {
  return {
    origin: { latitude: rawPosition.latitude, longitude: rawPosition.longitude },
    destination: { latitude: route.destination.latitude, longitude: route.destination.longitude },
    routeId: route.id,
    mode,
  };
}

/**
 * A reroute reply is applied only if the route it replaces is still the
 * active one, in the same navigation leg. Otherwise (a screen loaded the
 * next leg, the trip ended, or another reroute already landed) it is stale
 * and must be discarded.
 */
export function isRerouteResponseCurrent(
  request: RerouteRequest,
  current: { routeId: string | null; mode: string }
): boolean {
  return current.routeId === request.routeId && current.mode === request.mode;
}
