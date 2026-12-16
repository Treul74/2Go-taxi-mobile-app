/**
 * CourseFilter — the Driver's filtered direction of travel ("course") for
 * course-up navigation. One value, consumed by both the camera bearing
 * (CameraController) and the navigation arrow, so the two can never disagree.
 *
 * Pure and stateless: `updateCourse(state, input, math)` returns the next
 * state. It does not subscribe to GPS — NavigationProvider feeds it the
 * fixes GPSManager already delivers, so GPS ownership is unchanged.
 *
 * Rules:
 *  - Moving / stationary uses hysteresis, so stopping at a light never
 *    rotates the map and a slow crawl doesn't flicker between states.
 *  - While stationary, or when a fix is too inaccurate, the last trusted
 *    course is held. "Unknown" is never turned into north (0°).
 *  - Course comes from the bearing between two accepted fixes far enough
 *    apart to beat their GPS error; otherwise from the OS course when
 *    moving fast enough for it to be meaningful; otherwise, only while no
 *    course exists yet, from the active route's segment bearing.
 *  - Smoothing is time-based along the shortest arc, with a rotation rate
 *    limit, so a single bad measurement can't swing the map.
 *  - Fixes older than the last processed one are ignored.
 *
 * Distance/bearing math is passed in (`CourseMath`) rather than imported,
 * so this file stays free of path-alias imports and can be unit tested with
 * `node --test` directly; NavigationProvider passes the shared
 * `src/lib/distance.ts` / `src/lib/routeSnapping.ts` implementations.
 */

export interface CoursePoint {
  latitude: number;
  longitude: number;
}

export interface CourseMath {
  distanceMeters: (a: CoursePoint, b: CoursePoint) => number;
  bearingDegrees: (a: CoursePoint, b: CoursePoint) => number;
}

export interface CourseInput {
  coordinate: CoursePoint;
  /** OS-reported course in degrees, if any. */
  heading?: number;
  /** Meters per second, if known. */
  speed?: number;
  /** Horizontal accuracy in meters, if known. */
  accuracy?: number;
  /** Unix ms timestamp of the fix. */
  timestamp: number;
  /** Bearing of the active route at the driver's snapped position, if a route exists. */
  routeBearing?: number | null;
}

export interface CourseState {
  /** Filtered course in degrees [0, 360), or null when none is known yet. */
  course: number | null;
  isMoving: boolean;
  /** Last fix used as the start point for a position-derived bearing. */
  anchor: { point: CoursePoint; timestamp: number } | null;
  /** Timestamp of the last processed fix (for ordering and smoothing time). */
  lastTimestamp: number | null;
  /** Since when speed has been below the stop threshold, while moving. */
  slowSinceMs: number | null;
}

export const INITIAL_COURSE_STATE: CourseState = {
  course: null,
  isMoving: false,
  anchor: null,
  lastTimestamp: null,
  slowSinceMs: null,
};

/** Speed (m/s, ~7 km/h) at which the driver counts as moving. */
export const MOVING_SPEED_MPS = 2;
/** Speed (m/s, ~3 km/h) below which the driver may count as stopped. */
export const STOPPED_SPEED_MPS = 0.8;
/** How long speed must stay below `STOPPED_SPEED_MPS` before "stopped". */
export const STOP_CONFIRM_MS = 2000;
/** Fixes less accurate than this never change the course. */
export const MAX_COURSE_ACCURACY_M = 25;
/** Minimum separation between two fixes for a position-derived bearing. */
export const MIN_BEARING_DISTANCE_M = 8;
/** The OS course is only trusted at or above this speed (m/s, ~11 km/h). */
export const MIN_OS_COURSE_SPEED_MPS = 3;
/** Smoothing time constant (s): ~63% of a change lands in this time. */
export const SMOOTHING_TAU_S = 0.6;
/** Rotation rate limit (degrees/second). */
export const MAX_ROTATION_DEG_PER_S = 90;

function normalize(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

/** Signed shortest-arc difference from `from` to `to`, in [-180, 180). */
function shortestDelta(from: number, to: number): number {
  return ((normalize(to) - normalize(from) + 540) % 360) - 180;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Moves `current` toward `target` along the shortest arc, time-smoothed and rate-limited. */
function smoothToward(current: number, target: number, dtSeconds: number): number {
  const delta = shortestDelta(current, target);
  const alpha = 1 - Math.exp(-Math.max(dtSeconds, 0) / SMOOTHING_TAU_S);
  const maxStep = MAX_ROTATION_DEG_PER_S * Math.max(dtSeconds, 0);
  const step = Math.max(-maxStep, Math.min(maxStep, delta * alpha));
  return normalize(current + step);
}

/**
 * Feeds one accepted fix into the filter and returns the next state. Pure:
 * the same inputs always give the same output.
 */
export function updateCourse(state: CourseState, input: CourseInput, math: CourseMath): CourseState {
  // Out-of-order or duplicate fixes never move the filter backwards.
  if (state.lastTimestamp !== null && input.timestamp <= state.lastTimestamp) {
    return state;
  }

  const dtSeconds = state.lastTimestamp === null ? 0 : (input.timestamp - state.lastTimestamp) / 1000;
  const accurate = !isFiniteNumber(input.accuracy) || input.accuracy <= MAX_COURSE_ACCURACY_M;

  // Speed: OS speed when reported, else implied from the anchor.
  let speed = isFiniteNumber(input.speed) && input.speed >= 0 ? input.speed : null;
  const anchorDistance = state.anchor ? math.distanceMeters(state.anchor.point, input.coordinate) : 0;
  if (speed === null && state.anchor) {
    const anchorSeconds = (input.timestamp - state.anchor.timestamp) / 1000;
    speed = anchorSeconds > 0 ? anchorDistance / anchorSeconds : null;
  }

  // Moving / stopped with hysteresis.
  let isMoving = state.isMoving;
  let slowSinceMs = state.slowSinceMs;
  if (speed !== null) {
    if (!isMoving) {
      if (speed >= MOVING_SPEED_MPS && accurate) {
        isMoving = true;
        slowSinceMs = null;
      }
    } else if (speed < STOPPED_SPEED_MPS) {
      slowSinceMs = slowSinceMs ?? input.timestamp;
      if (input.timestamp - slowSinceMs >= STOP_CONFIRM_MS) {
        isMoving = false;
        slowSinceMs = null;
      }
    } else {
      slowSinceMs = null;
    }
  }

  // Pick one course measurement for this fix (or none).
  let measurement: number | null = null;
  let anchor = state.anchor;

  if (!accurate) {
    // Too inaccurate to steer by — hold everything, keep the anchor.
  } else if (!anchor) {
    anchor = { point: input.coordinate, timestamp: input.timestamp };
  } else {
    const minSeparation = Math.max(MIN_BEARING_DISTANCE_M, 1.5 * (input.accuracy ?? 0));
    if (anchorDistance >= minSeparation) {
      // Also require this fix itself to show movement: during the
      // stop-confirmation window the driver is still "moving", but a
      // near-zero speed means the displacement is jitter, not travel.
      if (isMoving && (speed === null || speed >= STOPPED_SPEED_MPS)) {
        measurement = math.bearingDegrees(anchor.point, input.coordinate);
      }
      // Advance the anchor whether or not we used it, so a stationary
      // jitter cloud never accumulates into one long fake displacement.
      anchor = { point: input.coordinate, timestamp: input.timestamp };
    }
  }

  if (
    measurement === null &&
    accurate &&
    isMoving &&
    speed !== null &&
    speed >= MIN_OS_COURSE_SPEED_MPS &&
    isFiniteNumber(input.heading) &&
    input.heading >= 0
  ) {
    measurement = normalize(input.heading);
  }

  let course = state.course;
  if (measurement !== null) {
    course = course === null ? measurement : smoothToward(course, measurement, dtSeconds);
  } else if (course === null && isFiniteNumber(input.routeBearing)) {
    // Nothing trusted yet: start from the road's own direction rather than north.
    course = normalize(input.routeBearing);
  }

  return {
    course,
    isMoving,
    anchor,
    lastTimestamp: input.timestamp,
    slowSinceMs,
  };
}
