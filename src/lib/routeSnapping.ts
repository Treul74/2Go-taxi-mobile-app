export interface LatLng {
  latitude: number;
  longitude: number;
}

/** Compass bearing in degrees (0 = north, clockwise) from `a` to `b`. */
export function calculateBearing(a: LatLng, b: LatLng): number {
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;

  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const bearing = (Math.atan2(y, x) * 180) / Math.PI;
  return (bearing + 360) % 360;
}

/** Meters per degree of latitude (~constant at all latitudes). */
const METERS_PER_DEGREE_LAT = 111320;

function toPlanarXY(point: LatLng, originLat: number) {
  const metersPerDegreeLng = METERS_PER_DEGREE_LAT * Math.cos((originLat * Math.PI) / 180);
  return {
    x: point.longitude * metersPerDegreeLng,
    y: point.latitude * METERS_PER_DEGREE_LAT,
  };
}

function fromPlanarXY(xy: { x: number; y: number }, originLat: number): LatLng {
  const metersPerDegreeLng = METERS_PER_DEGREE_LAT * Math.cos((originLat * Math.PI) / 180);
  return {
    longitude: xy.x / metersPerDegreeLng,
    latitude: xy.y / METERS_PER_DEGREE_LAT,
  };
}

export interface RouteSnapResult {
  position: LatLng;
  /** Forward bearing (0 = north) of the route segment the point snapped onto. */
  segmentBearing: number;
  /** Index `i` such that the snap landed on the segment between `path[i]` and `path[i + 1]` — lets a caller compute distance travelled along the path without re-deriving the nearest segment itself. */
  segmentIndex: number;
}

/**
 * Projects `point` onto the nearest segment of `path` (a directed polyline,
 * e.g. a Directions API route) using a local equirectangular approximation —
 * accurate enough at city scale and far cheaper than a Roads API round trip
 * on every GPS fix. Returns `null` when `path` has fewer than two vertices.
 */
export function snapToPath(point: LatLng, path: LatLng[]): RouteSnapResult | null {
  if (path.length < 2) return null;

  const originLat = point.latitude;
  const p = toPlanarXY(point, originLat);

  let best: { xy: { x: number; y: number }; bearing: number; distSq: number; index: number } | null = null;

  for (let i = 0; i < path.length - 1; i++) {
    const a = toPlanarXY(path[i], originLat);
    const b = toPlanarXY(path[i + 1], originLat);

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSq = dx * dx + dy * dy;

    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq));

    const projX = a.x + t * dx;
    const projY = a.y + t * dy;
    const distSq = (p.x - projX) ** 2 + (p.y - projY) ** 2;

    if (!best || distSq < best.distSq) {
      best = { xy: { x: projX, y: projY }, bearing: calculateBearing(path[i], path[i + 1]), distSq, index: i };
    }
  }

  return {
    position: fromPlanarXY(best!.xy, originLat),
    segmentBearing: best!.bearing,
    segmentIndex: best!.index,
  };
}

/** Planar distance in meters between two nearby points (same equirectangular approximation as `snapToPath`). */
function planarDistanceMeters(a: LatLng, b: LatLng): number {
  const pa = toPlanarXY(a, a.latitude);
  const pb = toPlanarXY(b, a.latitude);
  return Math.hypot(pb.x - pa.x, pb.y - pa.y);
}

/** Absolute shortest-arc difference between two bearings, in [0, 180]. */
function bearingDifference(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/** Consecutive points closer than this are treated as duplicates when joining step paths. */
const DUPLICATE_POINT_METERS = 0.5;

/**
 * Joins per-step polylines (Google Directions `steps[].polyline`, already
 * decoded) into one detailed route path for road matching and off-route
 * checks. The overview polyline is simplified and can sit metres off the
 * real road on bends; step polylines follow it closely.
 *
 * - Consecutive duplicate points (a step usually starts where the previous
 *   one ended) are dropped.
 * - A gap between one step's end and the next step's start is bridged by a
 *   straight segment, so the path stays continuous.
 * - A step with fewer than two points contributes whatever points it has.
 * - Returns `fallback` when the joined result has fewer than two points.
 */
export function joinStepPaths(stepPaths: LatLng[][], fallback: LatLng[]): LatLng[] {
  const joined: LatLng[] = [];
  for (const stepPath of stepPaths) {
    for (const point of stepPath) {
      const last = joined[joined.length - 1];
      if (last && planarDistanceMeters(last, point) < DUPLICATE_POINT_METERS) continue;
      joined.push(point);
    }
  }
  return joined.length >= 2 ? joined : fallback;
}

/** Smallest snapping tolerance (m): roads are a few metres wide and consumer GPS is rarely better. */
export const MIN_MATCH_DISTANCE_M = 15;
/** Largest snapping tolerance (m): beyond this the driver is on another road, not the planned one. */
export const MAX_MATCH_DISTANCE_M = 40;
/** Direction tolerance (deg) between the driver's course and a route segment. */
export const MATCH_BEARING_TOLERANCE_DEG = 75;
/** Wider direction tolerance (deg) for the segment just matched and the next two, so a course that lags through a bend doesn't drop the match. Still rejects the opposite direction. */
export const CONTINUITY_BEARING_TOLERANCE_DEG = 110;
/** Score penalty (m) for matching further back along the route than the previous match. */
const BACKTRACK_PENALTY_M = 15;
/** Score cost (m per degree) of direction mismatch, so the better-aligned of two near segments wins. */
const BEARING_WEIGHT_M_PER_DEG = 0.1;

/**
 * Accuracy-aware snapping tolerance for showing the driver on the planned
 * route: 1.5 × the fix's accuracy, kept within [15 m, 40 m]. While already
 * matched it is widened by 25% so a fix near the edge doesn't make the
 * marker flicker between road and raw position.
 */
export function matchToleranceMeters(accuracyMeters: number | null | undefined, wasMatched: boolean): number {
  // Unknown accuracy: use the minimum tolerance rather than guessing wide.
  const accuracy = typeof accuracyMeters === 'number' && Number.isFinite(accuracyMeters) ? accuracyMeters : 0;
  const base = Math.min(MAX_MATCH_DISTANCE_M, Math.max(MIN_MATCH_DISTANCE_M, 1.5 * accuracy));
  return wasMatched ? base * 1.25 : base;
}

export interface MatchToPathOptions {
  /** Segments further than this (m) from the point are never matched. */
  maxDistanceM: number;
  /** The driver's filtered course; when given, segments pointing a different way are rejected. */
  course?: number | null;
  /** Direction tolerance (deg) when `course` is given. Default `MATCH_BEARING_TOLERANCE_DEG`. */
  maxBearingDiffDeg?: number;
  /** Segment index of the previous match, for continuity through bends and to avoid jumping backwards. */
  previousSegmentIndex?: number | null;
}

export interface RouteMatchResult extends RouteSnapResult {
  /** Distance in meters from the input point to the matched position. */
  distanceM: number;
}

/**
 * Bounded, direction-aware matching of a GPS point onto a directed route
 * path. Unlike `snapToPath` (unrestricted nearest segment), this returns
 * `null` — meaning "the driver is not on this route, show the real
 * position" — when no segment is both close enough and pointing the way
 * the driver is travelling. That keeps a driver on a parallel road, the
 * opposite carriageway, or after a U-turn from being pinned to the plan.
 *
 * Among the eligible segments the lowest score wins: distance, plus a small
 * cost per degree of direction mismatch, plus a penalty for matching behind
 * the previous match.
 */
export function matchToPath(point: LatLng, path: LatLng[], options: MatchToPathOptions): RouteMatchResult | null {
  if (path.length < 2) return null;

  const course = typeof options.course === 'number' && Number.isFinite(options.course) ? options.course : null;
  const maxBearingDiff = options.maxBearingDiffDeg ?? MATCH_BEARING_TOLERANCE_DEG;
  const previous = options.previousSegmentIndex ?? null;
  const originLat = point.latitude;
  const p = toPlanarXY(point, originLat);

  let best: { xy: { x: number; y: number }; bearing: number; index: number; distance: number; score: number } | null = null;

  for (let i = 0; i < path.length - 1; i++) {
    const a = toPlanarXY(path[i], originLat);
    const b = toPlanarXY(path[i + 1], originLat);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq === 0) continue;

    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq));
    const projX = a.x + t * dx;
    const projY = a.y + t * dy;
    const distance = Math.hypot(p.x - projX, p.y - projY);
    if (distance > options.maxDistanceM) continue;

    const bearing = calculateBearing(path[i], path[i + 1]);
    let bearingDiff = 0;
    if (course !== null) {
      bearingDiff = bearingDifference(course, bearing);
      const isContinuation = previous !== null && i >= previous && i <= previous + 2;
      const tolerance = isContinuation ? Math.max(maxBearingDiff, CONTINUITY_BEARING_TOLERANCE_DEG) : maxBearingDiff;
      if (bearingDiff > tolerance) continue;
    }

    const backtrack = previous !== null && i < previous - 1 ? BACKTRACK_PENALTY_M : 0;
    const score = distance + bearingDiff * BEARING_WEIGHT_M_PER_DEG + backtrack;
    if (!best || score < best.score) {
      best = { xy: { x: projX, y: projY }, bearing, index: i, distance, score };
    }
  }

  if (!best) return null;
  return {
    position: fromPlanarXY(best.xy, originLat),
    segmentBearing: best.bearing,
    segmentIndex: best.index,
    distanceM: best.distance,
  };
}
