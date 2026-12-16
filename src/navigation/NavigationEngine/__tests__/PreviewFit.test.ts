/**
 * Tests for PreviewFit.ts — the Customer booking route fit (PREVIEW /
 * MATCHING) CameraController drives through the map's native
 * fitToCoordinates. Uses Node's built-in test runner (node:test).
 *
 * Run: node --test --experimental-strip-types src/navigation/NavigationEngine/__tests__/PreviewFit.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PREVIEW_FALLBACK_BOTTOM_RESERVE,
  PREVIEW_FIT_MARGIN,
  PREVIEW_MATERIAL_CHANGE_PT,
  PREVIEW_MIN_SPAN_METERS,
  PREVIEW_MIN_VISIBLE_SIZE,
  PREVIEW_TOP_CONTROLS_HEIGHT,
  isPreviewFitReady,
  previewEdgePadding,
  previewFitCorners,
  previewFitPoints,
  shouldRefitPreview,
  type PreviewFitInput,
} from '../PreviewFit.ts';

// Lusaka-ish origin.
const ORIGIN = { latitude: -15.4167, longitude: 28.2833 };
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((ORIGIN.latitude * Math.PI) / 180);

/** Point `north`/`east` meters from ORIGIN. */
function at(northM: number, eastM: number) {
  return { latitude: ORIGIN.latitude + northM / M_PER_DEG_LAT, longitude: ORIGIN.longitude + eastM / M_PER_DEG_LNG };
}

function spanMeters(corners: [{ latitude: number; longitude: number }, { latitude: number; longitude: number }]) {
  const [sw, ne] = corners;
  return {
    northSouth: (ne.latitude - sw.latitude) * M_PER_DEG_LAT,
    eastWest: (ne.longitude - sw.longitude) * M_PER_DEG_LNG,
  };
}

function contains(corners: ReturnType<typeof previewFitCorners>, point: { latitude: number; longitude: number }) {
  assert.ok(corners);
  const [sw, ne] = corners;
  return (
    point.latitude >= sw.latitude - 1e-12 &&
    point.latitude <= ne.latitude + 1e-12 &&
    point.longitude >= sw.longitude - 1e-12 &&
    point.longitude <= ne.longitude + 1e-12
  );
}

const SAFE = { top: 47, right: 0, bottom: 34, left: 0 };
const VIEWPORT = { width: 390, height: 844 };

function input(overrides: Partial<PreviewFitInput> = {}): PreviewFitInput {
  return {
    mode: 'PREVIEW',
    routeId: 'route-1',
    pickup: at(0, 0),
    destination: at(2000, 1500),
    viewport: { ...VIEWPORT },
    padding: previewEdgePadding(SAFE, 363, VIEWPORT),
    ...overrides,
  };
}

describe('previewFitPoints + previewFitCorners — what is fitted', () => {
  test('short route: both endpoints and every route vertex are inside the fit', () => {
    const pickup = at(0, 0);
    const destination = at(600, 300);
    const path = [pickup, at(200, 50), at(400, 250), destination];
    const corners = previewFitCorners(previewFitPoints(pickup, destination, path));
    for (const point of path) assert.ok(contains(corners, point));
  });

  test('long route (~40 km): the fit spans the whole route, not a zoomed-in part', () => {
    const pickup = at(0, 0);
    const destination = at(40_000, 10_000);
    const corners = previewFitCorners(previewFitPoints(pickup, destination, [pickup, at(20_000, 2_000), destination]));
    assert.ok(corners);
    const span = spanMeters(corners);
    assert.ok(Math.abs(span.northSouth - 40_000) < 1);
    assert.ok(Math.abs(span.eastWest - 10_000) < 1);
  });

  test('winding route: a bulge outside the endpoint box is included', () => {
    const pickup = at(0, 0);
    const destination = at(1000, 0);
    const bulge = at(500, -2500); // the road swings 2.5 km west of both endpoints
    const corners = previewFitCorners(previewFitPoints(pickup, destination, [pickup, bulge, destination]));
    assert.ok(contains(corners, bulge));
    assert.ok(contains(corners, pickup) && contains(corners, destination));
  });

  test('nearby pickup and drop-off: the fit is widened to the minimum span (no street-sign zoom)', () => {
    const pickup = at(0, 0);
    const destination = at(20, 10);
    const corners = previewFitCorners(previewFitPoints(pickup, destination, [pickup, destination]));
    assert.ok(corners);
    const span = spanMeters(corners);
    assert.ok(span.northSouth >= PREVIEW_MIN_SPAN_METERS - 0.5);
    assert.ok(span.eastWest >= PREVIEW_MIN_SPAN_METERS - 0.5);
    assert.ok(contains(corners, pickup) && contains(corners, destination));
  });

  test('a span already larger than the minimum is not changed', () => {
    const pickup = at(0, 0);
    const destination = at(5000, 5000);
    const corners = previewFitCorners([pickup, destination]);
    assert.deepEqual(corners, [pickup, destination]);
  });

  test('before the route arrives, pickup + drop-off alone are fitted', () => {
    const points = previewFitPoints(at(0, 0), at(800, 800), null);
    assert.equal(points.length, 2);
    assert.ok(previewFitCorners(points));
  });

  test('invalid or missing points are ignored; fewer than 2 points gives no fit', () => {
    assert.equal(previewFitPoints(null, undefined, [{ latitude: Number.NaN, longitude: 0 }]).length, 0);
    assert.equal(previewFitCorners(previewFitPoints(at(0, 0), null, [])), null);
  });
});

describe('previewEdgePadding — the visible area above the booking card', () => {
  test('bottom reserves the measured card height (which already holds the bottom safe area) plus a margin', () => {
    const padding = previewEdgePadding(SAFE, 363, VIEWPORT);
    assert.equal(padding.bottom, 363 + PREVIEW_FIT_MARGIN);
  });

  test('top reserves the safe area, the top map controls and a margin; sides a margin', () => {
    const padding = previewEdgePadding(SAFE, 363, VIEWPORT);
    assert.equal(padding.top, SAFE.top + PREVIEW_TOP_CONTROLS_HEIGHT + PREVIEW_FIT_MARGIN);
    assert.equal(padding.left, PREVIEW_FIT_MARGIN);
    assert.equal(padding.right, PREVIEW_FIT_MARGIN);
  });

  test('a taller card reserves more space (card height measurement is used)', () => {
    assert.ok(previewEdgePadding(SAFE, 500, VIEWPORT).bottom > previewEdgePadding(SAFE, 363, VIEWPORT).bottom);
  });

  test('no measured card (MATCHING): falls back to the previous bottom reservation above the safe area', () => {
    const padding = previewEdgePadding(SAFE, 0, VIEWPORT);
    assert.equal(padding.bottom, SAFE.bottom + PREVIEW_FALLBACK_BOTTOM_RESERVE + PREVIEW_FIT_MARGIN);
  });

  test('a tiny viewport is never padded shut', () => {
    const viewport = { width: 200, height: 400 };
    const padding = previewEdgePadding(SAFE, 380, viewport);
    assert.ok(viewport.height - padding.top - padding.bottom >= PREVIEW_MIN_VISIBLE_SIZE - 1);
    assert.ok(padding.top > 0 && padding.bottom > padding.top);
  });
});

describe('shouldRefitPreview — when the route is (re)fitted', () => {
  test('first fit', () => {
    assert.equal(shouldRefitPreview(null, input()), true);
  });

  test('route geometry arriving after PREVIEW started refits', () => {
    assert.equal(shouldRefitPreview(input({ routeId: null }), input({ routeId: 'route-1' })), true);
  });

  test('a replaced route refits', () => {
    assert.equal(shouldRefitPreview(input(), input({ routeId: 'route-2' })), true);
  });

  test('pickup change refits', () => {
    assert.equal(shouldRefitPreview(input(), input({ pickup: at(50, 0) })), true);
  });

  test('drop-off change refits', () => {
    assert.equal(shouldRefitPreview(input(), input({ destination: at(2500, 1500) })), true);
  });

  test('PREVIEW -> MATCHING refits once', () => {
    assert.equal(shouldRefitPreview(input(), input({ mode: 'MATCHING' })), true);
  });

  test('material viewport change refits (rotation, split screen)', () => {
    const rotated = { width: 844, height: 390 };
    assert.equal(shouldRefitPreview(input(), input({ viewport: rotated, padding: previewEdgePadding(SAFE, 363, rotated) })), true);
  });

  test('material card height change refits', () => {
    assert.equal(shouldRefitPreview(input(), input({ padding: previewEdgePadding(SAFE, 363 + PREVIEW_MATERIAL_CHANGE_PT, VIEWPORT) })), true);
  });

  test('sub-threshold layout jitter does not refit', () => {
    const jitter = input({
      viewport: { width: VIEWPORT.width, height: VIEWPORT.height - 3 },
      padding: previewEdgePadding(SAFE, 366, VIEWPORT),
    });
    assert.equal(shouldRefitPreview(input(), jitter), false);
  });

  test('manual exploration does not refit: panning/zooming/GPS change none of the inputs', () => {
    // CameraController builds the input from route, endpoints, viewport and
    // chrome only — the user's camera position is not an input, so after a
    // pan or pinch the next evaluation sees identical inputs.
    assert.equal(shouldRefitPreview(input(), input()), false);
  });
});

describe('isPreviewFitReady — never fits too early', () => {
  const ready = { viewportMeasured: true, mapReady: true, needsBookingCard: true, bottomSheetHeight: 363 };

  test('all measurements available', () => {
    assert.equal(isPreviewFitReady(ready), true);
  });

  test('waits for the real viewport (never the fallback size)', () => {
    assert.equal(isPreviewFitReady({ ...ready, viewportMeasured: false }), false);
  });

  test('waits for onMapReady', () => {
    assert.equal(isPreviewFitReady({ ...ready, mapReady: false }), false);
  });

  test('PREVIEW waits for the booking card measurement', () => {
    assert.equal(isPreviewFitReady({ ...ready, bottomSheetHeight: 0 }), false);
  });

  test('MATCHING has no booking card to wait for', () => {
    assert.equal(isPreviewFitReady({ ...ready, needsBookingCard: false, bottomSheetHeight: 0 }), true);
  });
});
