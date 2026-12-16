/**
 * Tests for road matching (`routeSnapping.matchToPath`, `joinStepPaths`,
 * `matchToleranceMeters`) and off-route rerouting decisions
 * (`OffRouteMonitor`). Uses Node's built-in test runner (node:test).
 *
 * Run: node --test --experimental-strip-types src/navigation/NavigationEngine/__tests__/RouteMatching.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { joinStepPaths, matchToleranceMeters, matchToPath } from '../../../lib/routeSnapping.ts';
import {
  buildRerouteRequest,
  completeReroute,
  CONFIRM_FIXES,
  COOLDOWN_MS,
  IN_FLIGHT_TIMEOUT_MS,
  INITIAL_OFF_ROUTE_STATE,
  isRerouteResponseCurrent,
  OFF_ROUTE_BEARING_TOLERANCE_DEG,
  offRouteThresholdMeters,
  updateOffRoute,
  type OffRouteInput,
  type OffRouteState,
} from '../OffRouteMonitor.ts';

// Local metric grid around Lusaka: at(north, east) in meters.
const ORIGIN = { latitude: -15.4167, longitude: 28.2833 };
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((ORIGIN.latitude * Math.PI) / 180);
function at(northM: number, eastM: number) {
  return { latitude: ORIGIN.latitude + northM / M_PER_DEG_LAT, longitude: ORIGIN.longitude + eastM / M_PER_DEG_LNG };
}
/** Approximate meters between two grid points. */
function meters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  return Math.hypot((a.latitude - b.latitude) * M_PER_DEG_LAT, (a.longitude - b.longitude) * M_PER_DEG_LNG);
}

/** Planned route: 500 m north, then a right turn and 500 m east. */
const ROUTE = [at(0, 0), at(250, 0), at(500, 0), at(500, 250), at(500, 500)];

describe('matchToPath — bounded, direction-aware matching', () => {
  test('snaps onto the route within tolerance', () => {
    const match = matchToPath(at(100, 6), ROUTE, { maxDistanceM: 15, course: 0 });
    assert.ok(match);
    assert.ok(meters(match.position, at(100, 0)) < 0.5);
    assert.ok(Math.abs(match.distanceM - 6) < 0.5);
  });

  test('returns null (keep raw position) outside tolerance', () => {
    assert.equal(matchToPath(at(100, 60), ROUTE, { maxDistanceM: 15, course: 0 }), null);
  });

  test('a parallel road 25 m away is not matched onto the route', () => {
    assert.equal(matchToPath(at(200, 25), ROUTE, { maxDistanceM: matchToleranceMeters(5, false), course: 0 }), null);
  });

  test('the opposite-direction carriageway is not matched', () => {
    // Driving south 10 m beside a northbound route.
    assert.equal(matchToPath(at(200, 10), ROUTE, { maxDistanceM: 15, course: 180 }), null);
  });

  test('after a U-turn on the planned road the driver is not pinned to it', () => {
    assert.equal(matchToPath(at(200, 1), ROUTE, { maxDistanceM: 15, course: 180, previousSegmentIndex: 0 }), null);
  });

  test('without a course, matching falls back to distance only', () => {
    assert.ok(matchToPath(at(200, 1), ROUTE, { maxDistanceM: 15, course: null }));
  });

  test('turning onto another road at a junction releases the match', () => {
    // Planned route continues north; driver turned west at 250 m and is 30 m down that road.
    assert.equal(matchToPath(at(250, -30), ROUTE, { maxDistanceM: 15, course: 270, previousSegmentIndex: 0 }), null);
  });

  test('stays matched through the planned bend while the course lags', () => {
    // Just after the right turn: on the eastbound segment, course still only 30°.
    const match = matchToPath(at(502, 20), ROUTE, { maxDistanceM: 15, course: 30, previousSegmentIndex: 1 });
    assert.ok(match);
    assert.ok(match.segmentIndex >= 1);
    // Course lagging 100° behind the new segment is still accepted for the next segments.
    assert.ok(matchToPath(at(500, 40), ROUTE, { maxDistanceM: 15, course: 350, previousSegmentIndex: 2 }));
  });

  test('prefers the segment that matches the direction of travel', () => {
    // Route that comes back along a parallel line 8 m away (out and back).
    const outAndBack = [at(0, 0), at(300, 0), at(300, 8), at(0, 8)];
    const north = matchToPath(at(150, 5), outAndBack, { maxDistanceM: 15, course: 0 });
    const south = matchToPath(at(150, 3), outAndBack, { maxDistanceM: 15, course: 180 });
    assert.equal(north?.segmentIndex, 0);
    assert.equal(south?.segmentIndex, 2);
  });

  test('tolerance is accuracy-aware and widened while already matched', () => {
    assert.equal(matchToleranceMeters(5, false), 15);
    assert.equal(matchToleranceMeters(20, false), 30);
    assert.equal(matchToleranceMeters(100, false), 40);
    assert.equal(matchToleranceMeters(undefined, false), 15);
    assert.equal(matchToleranceMeters(20, true), 37.5);
  });
});

describe('joinStepPaths — detailed route geometry', () => {
  test('joins steps, drops duplicated boundary points and bridges gaps', () => {
    const steps = [
      [at(0, 0), at(100, 0)],
      [at(100, 0), at(100.1, 0), at(200, 0)], // duplicated start + near-duplicate
      [at(205, 0), at(300, 0)], // 5 m gap
    ];
    const joined = joinStepPaths(steps, []);
    assert.equal(joined.length, 5);
    assert.ok(meters(joined[3], at(205, 0)) < 0.01);
  });

  test('falls back when steps have no usable geometry', () => {
    const fallback = [at(0, 0), at(10, 0)];
    assert.equal(joinStepPaths([], fallback), fallback);
    assert.equal(joinStepPaths([[at(0, 0)]], fallback), fallback);
  });
});

function input(partial: Partial<OffRouteInput> & { timestamp: number }): OffRouteInput {
  return { routeId: 'r1', accuracy: 8, isMoving: true, onRoute: true, ...partial };
}
function feed(state: OffRouteState, inputs: OffRouteInput[]) {
  let s = state;
  const reroutes: number[] = [];
  for (const i of inputs) {
    const d = updateOffRoute(s, i);
    s = d.state;
    if (d.reroute) reroutes.push(i.timestamp);
  }
  return { state: s, reroutes };
}

describe('OffRouteMonitor — confirmation, gates and guards', () => {
  test('a single GPS spike does not reroute', () => {
    const { reroutes, state } = feed(INITIAL_OFF_ROUTE_STATE, [
      input({ timestamp: 1000 }),
      input({ timestamp: 2000, onRoute: false }),
      input({ timestamp: 3000 }),
      input({ timestamp: 4000 }),
    ]);
    assert.deepEqual(reroutes, []);
    assert.equal(state.offCount, 0);
  });

  test(`${CONFIRM_FIXES} consecutive off-route fixes trigger exactly one reroute`, () => {
    const { reroutes, state } = feed(INITIAL_OFF_ROUTE_STATE, [
      input({ timestamp: 1000, onRoute: false }),
      input({ timestamp: 2000, onRoute: false }),
      input({ timestamp: 3000, onRoute: false }),
      input({ timestamp: 4000, onRoute: false }),
    ]);
    assert.deepEqual(reroutes, [3000]);
    assert.equal(state.inFlightSinceMs, 3000);
  });

  test('returning to the route resets the deviation counter', () => {
    const { reroutes } = feed(INITIAL_OFF_ROUTE_STATE, [
      input({ timestamp: 1000, onRoute: false }),
      input({ timestamp: 2000, onRoute: false }),
      input({ timestamp: 3000, onRoute: true }),
      input({ timestamp: 4000, onRoute: false }),
      input({ timestamp: 5000, onRoute: false }),
    ]);
    assert.deepEqual(reroutes, []);
  });

  test('poor or unknown accuracy never counts towards a reroute', () => {
    const poor = feed(INITIAL_OFF_ROUTE_STATE, [1, 2, 3, 4, 5].map((n) => input({ timestamp: n * 1000, onRoute: false, accuracy: 45 })));
    const unknown = feed(INITIAL_OFF_ROUTE_STATE, [1, 2, 3, 4, 5].map((n) => input({ timestamp: n * 1000, onRoute: false, accuracy: null })));
    assert.deepEqual(poor.reroutes, []);
    assert.deepEqual(unknown.reroutes, []);
  });

  test('no reroute while stationary', () => {
    const { reroutes } = feed(INITIAL_OFF_ROUTE_STATE, [1, 2, 3, 4, 5].map((n) => input({ timestamp: n * 1000, onRoute: false, isMoving: false })));
    assert.deepEqual(reroutes, []);
  });

  test('in-flight guard: no second request while one is outstanding', () => {
    const offFixes = Array.from({ length: 15 }, (_, n) => input({ timestamp: (n + 1) * 1000, onRoute: false }));
    const { reroutes } = feed(INITIAL_OFF_ROUTE_STATE, offFixes);
    // Cooldown has passed by t=13s, but the first request never completed.
    assert.deepEqual(reroutes, [3000]);
  });

  test('cooldown: after completion, the next request waits for the cooldown', () => {
    let { state } = feed(INITIAL_OFF_ROUTE_STATE, [1, 2, 3].map((n) => input({ timestamp: n * 1000, onRoute: false })));
    state = completeReroute(state);
    const later = feed(state, Array.from({ length: 12 }, (_, n) => input({ timestamp: 4000 + n * 1000, onRoute: false })));
    assert.deepEqual(later.reroutes, [3000 + COOLDOWN_MS]);
  });

  test('a hung request is released after the in-flight timeout', () => {
    let { state } = feed(INITIAL_OFF_ROUTE_STATE, [1, 2, 3].map((n) => input({ timestamp: n * 1000, onRoute: false })));
    const after = feed(state, [input({ timestamp: 3000 + IN_FLIGHT_TIMEOUT_MS, onRoute: false })]);
    state = after.state;
    assert.deepEqual(after.reroutes, [3000 + IN_FLIGHT_TIMEOUT_MS]);
  });

  test('a new active route resets the counter', () => {
    const { reroutes } = feed(INITIAL_OFF_ROUTE_STATE, [
      input({ timestamp: 1000, onRoute: false }),
      input({ timestamp: 2000, onRoute: false }),
      input({ timestamp: 3000, onRoute: false, routeId: 'r2' }),
    ]);
    assert.deepEqual(reroutes, []);
  });

  test('off-route threshold grows with poorer accuracy', () => {
    assert.equal(offRouteThresholdMeters(5), 35);
    assert.equal(offRouteThresholdMeters(25), 50);
    assert.equal(offRouteThresholdMeters(undefined), 35);
  });
});

describe('Off-route geometry on the raw fix', () => {
  function onRoute(point: { latitude: number; longitude: number }, accuracy: number, course: number | null) {
    return (
      matchToPath(point, ROUTE, {
        maxDistanceM: offRouteThresholdMeters(accuracy),
        course,
        maxBearingDiffDeg: OFF_ROUTE_BEARING_TOLERANCE_DEG,
      }) !== null
    );
  }

  test('GPS scatter beside the route is still on route', () => {
    assert.equal(onRoute(at(200, 20), 8, 0), true);
  });

  test('a side road 60 m away is off route', () => {
    assert.equal(onRoute(at(250, -60), 8, 270), false);
  });

  test('driving the planned road the wrong way is off route', () => {
    assert.equal(onRoute(at(200, 2), 8, 180), false);
  });
});

describe('Reroute requests keep the trip destination and drop stale replies', () => {
  const route = { id: 'r1', destination: at(500, 500) };

  test('origin is the raw position and destination is the existing one', () => {
    const raw = at(250, -60);
    const request = buildRerouteRequest(raw, route, 'TRIP_IN_PROGRESS');
    assert.deepEqual(request.origin, raw);
    assert.deepEqual(request.destination, route.destination);
    assert.notEqual(request.destination, route.destination); // a copy, not the live object
  });

  test('reply applies only to the same route and leg', () => {
    const request = buildRerouteRequest(at(0, 0), route, 'TRIP_IN_PROGRESS');
    assert.equal(isRerouteResponseCurrent(request, { routeId: 'r1', mode: 'TRIP_IN_PROGRESS' }), true);
    assert.equal(isRerouteResponseCurrent(request, { routeId: 'r2', mode: 'TRIP_IN_PROGRESS' }), false);
    assert.equal(isRerouteResponseCurrent(request, { routeId: 'r1', mode: 'ARRIVED_DROPOFF' }), false);
    assert.equal(isRerouteResponseCurrent(request, { routeId: null, mode: 'IDLE' }), false);
  });
});
