/**
 * PreviewFit — the Customer booking route fit (PREVIEW / MATCHING), as pure
 * functions CameraController uses to drive the map's NATIVE
 * `fitToCoordinates`. The native fit places pickup, drop-off and the whole
 * route inside the area left after `edgePadding`, so the route is framed in
 * the visible map ABOVE the fixed booking card on both Google Maps (Android)
 * and Apple Maps (iOS) — no engine-side zoom maths, no `mapPadding` (so
 * nothing is reserved twice).
 *
 * Padding units: points on both platforms. react-native-maps 1.29.x on
 * Android multiplies `edgePadding` by the display density itself
 * (`MapView.appendMapPadding`), and iOS takes points natively.
 *
 * Import-free (types are declared locally) so it can be unit tested with
 * `node --test`.
 */

interface Point {
  latitude: number;
  longitude: number;
}

interface Padding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface Size {
  width: number;
  height: number;
}

/** Comfortable gap (pt) between the fitted route and each obstruction or screen edge. */
export const PREVIEW_FIT_MARGIN = 32;
/** Height (pt) below the safe-area top used by CustomerHome's top-of-map controls (map-type toggle, province label, service-area banner). */
export const PREVIEW_TOP_CONTROLS_HEIGHT = 56;
/** Bottom reservation (pt, above the safe area) when no booking card is measured — e.g. MATCHING, whose overlay draws its own sheet. Same value the previous fit reserved. */
export const PREVIEW_FALLBACK_BOTTOM_RESERVE = 300;
/** Smallest visible fit area (pt) that padding may leave on either axis on very small screens. */
export const PREVIEW_MIN_VISIBLE_SIZE = 120;
/** Smallest geographic span (m) the fit covers on each axis, so nearby pickup/drop-off don't zoom to street-sign level. */
export const PREVIEW_MIN_SPAN_METERS = 300;
/** A viewport or padding change smaller than this (pt) is not material and never refits (keyboard jitter, sub-pixel layout passes). */
export const PREVIEW_MATERIAL_CHANGE_PT = 24;

const METERS_PER_DEGREE_LAT = 111_320;

function isValidPoint(point: Point | null | undefined): point is Point {
  return (
    !!point &&
    Number.isFinite(point.latitude) &&
    Number.isFinite(point.longitude) &&
    Math.abs(point.latitude) <= 90 &&
    Math.abs(point.longitude) <= 180
  );
}

/** Every point the fit must contain: pickup, drop-off and every vertex of the route geometry (stops join here once supported). */
export function previewFitPoints(
  pickup: Point | null | undefined,
  destination: Point | null | undefined,
  routePath: readonly Point[] | null | undefined
): Point[] {
  const points: Point[] = [];
  if (isValidPoint(pickup)) points.push(pickup);
  if (isValidPoint(destination)) points.push(destination);
  for (const point of routePath ?? []) {
    if (isValidPoint(point)) points.push(point);
  }
  return points;
}

/**
 * The two corners (south-west, north-east) of the points' bounding box,
 * widened around its centre to at least `minSpanMeters` on each axis. Two
 * corners frame exactly what all the points would, while keeping the native
 * call small for long routes. Null when there are fewer than 2 points.
 */
export function previewFitCorners(points: readonly Point[], minSpanMeters: number = PREVIEW_MIN_SPAN_METERS): [Point, Point] | null {
  if (points.length < 2) return null;

  let minLat = points[0].latitude;
  let maxLat = minLat;
  let minLng = points[0].longitude;
  let maxLng = minLng;
  for (const point of points) {
    minLat = Math.min(minLat, point.latitude);
    maxLat = Math.max(maxLat, point.latitude);
    minLng = Math.min(minLng, point.longitude);
    maxLng = Math.max(maxLng, point.longitude);
  }

  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;
  const minLatSpan = minSpanMeters / METERS_PER_DEGREE_LAT;
  const cosLat = Math.max(Math.cos((centerLat * Math.PI) / 180), 0.01);
  const minLngSpan = minSpanMeters / (METERS_PER_DEGREE_LAT * cosLat);

  if (maxLat - minLat < minLatSpan) {
    minLat = centerLat - minLatSpan / 2;
    maxLat = centerLat + minLatSpan / 2;
  }
  if (maxLng - minLng < minLngSpan) {
    minLng = centerLng - minLngSpan / 2;
    maxLng = centerLng + minLngSpan / 2;
  }

  return [
    { latitude: minLat, longitude: minLng },
    { latitude: maxLat, longitude: maxLng },
  ];
}

/** Shrinks a pair of opposite paddings proportionally so at least PREVIEW_MIN_VISIBLE_SIZE stays visible between them. */
function fitPair(start: number, end: number, size: number): [number, number] {
  const available = size - PREVIEW_MIN_VISIBLE_SIZE;
  const total = start + end;
  if (total <= available || total <= 0) return [start, end];
  const scale = Math.max(available, 0) / total;
  return [Math.round(start * scale), Math.round(end * scale)];
}

/**
 * Edge padding (pt) that leaves exactly the visible map area for the fit:
 * - top: safe area + top map controls + margin;
 * - bottom: the booking card's measured height (it already contains the
 *   bottom safe area it pads itself with) + margin, or the fallback
 *   reservation above the safe area when no card is measured;
 * - left/right: safe area + margin.
 * Scaled down only when a tiny viewport couldn't otherwise show anything.
 */
export function previewEdgePadding(safeArea: Padding, bottomSheetHeight: number, viewport: Size): Padding {
  const top = safeArea.top + PREVIEW_TOP_CONTROLS_HEIGHT + PREVIEW_FIT_MARGIN;
  const bottom =
    (bottomSheetHeight > 0 ? bottomSheetHeight : safeArea.bottom + PREVIEW_FALLBACK_BOTTOM_RESERVE) + PREVIEW_FIT_MARGIN;
  const left = safeArea.left + PREVIEW_FIT_MARGIN;
  const right = safeArea.right + PREVIEW_FIT_MARGIN;

  const [fittedTop, fittedBottom] = fitPair(top, bottom, viewport.height);
  const [fittedLeft, fittedRight] = fitPair(left, right, viewport.width);
  return { top: fittedTop, right: fittedRight, bottom: fittedBottom, left: fittedLeft };
}

/** What a preview fit was computed from — compared to decide whether a new fit is due. */
export interface PreviewFitInput {
  mode: string;
  routeId: string | null;
  pickup: Point | null;
  destination: Point | null;
  viewport: Size;
  padding: Padding;
}

function samePoint(a: Point | null, b: Point | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.latitude === b.latitude && a.longitude === b.longitude;
}

function materiallyDifferent(a: number, b: number): boolean {
  return Math.abs(a - b) >= PREVIEW_MATERIAL_CHANGE_PT;
}

/**
 * Whether the route must be (re)fitted: on the first fit, a mode change, a
 * new route (geometry), a pickup or drop-off change, or a material viewport
 * / card-height / padding change. Everything else — GPS fixes, the user
 * panning or pinching, region-change callbacks — leaves the user's camera
 * alone, because none of them change these inputs.
 */
export function shouldRefitPreview(previous: PreviewFitInput | null, next: PreviewFitInput): boolean {
  if (!previous) return true;
  if (previous.mode !== next.mode) return true;
  if (previous.routeId !== next.routeId) return true;
  if (!samePoint(previous.pickup, next.pickup) || !samePoint(previous.destination, next.destination)) return true;
  if (
    materiallyDifferent(previous.viewport.width, next.viewport.width) ||
    materiallyDifferent(previous.viewport.height, next.viewport.height)
  ) {
    return true;
  }
  return (
    materiallyDifferent(previous.padding.top, next.padding.top) ||
    materiallyDifferent(previous.padding.bottom, next.padding.bottom) ||
    materiallyDifferent(previous.padding.left, next.padding.left) ||
    materiallyDifferent(previous.padding.right, next.padding.right)
  );
}

/**
 * Whether a fit may run now. Never against the fallback viewport or an
 * unready map; in PREVIEW also not before the booking card has been
 * measured, so the first fit already keeps the route above the card.
 */
export function isPreviewFitReady(args: {
  viewportMeasured: boolean;
  mapReady: boolean;
  needsBookingCard: boolean;
  bottomSheetHeight: number;
}): boolean {
  if (!args.viewportMeasured || !args.mapReady) return false;
  return !args.needsBookingCard || args.bottomSheetHeight > 0;
}
