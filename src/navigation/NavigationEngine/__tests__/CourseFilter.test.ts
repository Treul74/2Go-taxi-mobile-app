/**
 * Tests for CourseFilter.ts — the Driver's filtered course for course-up
 * navigation. Uses Node's built-in test runner (node:test).
 *
 * Run: node --test --experimental-strip-types src/navigation/NavigationEngine/__tests__/CourseFilter.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateDistanceMeters } from '../../../lib/distance.ts';
import { calculateBearing } from '../../../lib/routeSnapping.ts';
import { INITIAL_COURSE_STATE, updateCourse, type CourseInput, type CourseMath, type CourseState } from '../CourseFilter.ts';

const MATH: CourseMath = {
  distanceMeters: (a, b) => calculateDistanceMeters(a.latitude, a.longitude, b.latitude, b.longitude),
  bearingDegrees: calculateBearing,
};

// Lusaka-ish origin; ~1e-5 deg latitude ≈ 1.11 m.
const ORIGIN = { latitude: -15.4167, longitude: 28.2833 };
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((ORIGIN.latitude * Math.PI) / 180);

/** Point `north`/`east` meters from ORIGIN. */
function at(northM: number, eastM: number) {
  return {
    latitude: ORIGIN.latitude + northM / M_PER_DEG_LAT,
    longitude: ORIGIN.longitude + eastM / M_PER_DEG_LNG,
  };
}

function run(inputs: CourseInput[], start: CourseState = INITIAL_COURSE_STATE): CourseState {
  return inputs.reduce((state, input) => updateCourse(state, input, MATH), start);
}

/** Smallest absolute angle between two bearings. */
function angleBetween(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

/** Straight drive at `speed` m/s on bearing `bearingDeg`, one fix per second. */
function drive(
  from: { n: number; e: number },
  bearingDeg: number,
  speed: number,
  seconds: number,
  t0: number,
  extra: Partial<CourseInput> = {}
): CourseInput[] {
  const rad = (bearingDeg * Math.PI) / 180;
  const out: CourseInput[] = [];
  for (let i = 1; i <= seconds; i++) {
    const d = speed * i;
    out.push({
      coordinate: at(from.n + d * Math.cos(rad), from.e + d * Math.sin(rad)),
      speed,
      accuracy: 5,
      timestamp: t0 + i * 1000,
      ...extra,
    });
  }
  return out;
}

describe('CourseFilter', () => {
  test('starts with no course — never defaults to north', () => {
    const state = run([{ coordinate: at(0, 0), speed: 0, accuracy: 5, timestamp: 1000 }]);
    assert.equal(state.course, null);
  });

  test('seeds from the route bearing when nothing better exists', () => {
    const state = run([{ coordinate: at(0, 0), speed: 0, accuracy: 5, timestamp: 1000, routeBearing: 135 }]);
    assert.equal(state.course, 135);
  });

  test('a straight drive east converges to ~90°', () => {
    const state = run([{ coordinate: at(0, 0), speed: 10, accuracy: 5, timestamp: 0 }, ...drive({ n: 0, e: 0 }, 90, 10, 10, 0)]);
    assert.ok(state.course !== null && angleBetween(state.course, 90) < 2, `course=${state.course}`);
    assert.equal(state.isMoving, true);
  });

  test('ignores an Android-style 0° heading and follows the real movement', () => {
    const state = run([
      { coordinate: at(0, 0), speed: 10, accuracy: 5, timestamp: 0, heading: 0 },
      ...drive({ n: 0, e: 0 }, 90, 10, 10, 0, { heading: 0 }),
    ]);
    assert.ok(state.course !== null && angleBetween(state.course, 90) < 5, `course=${state.course}`);
  });

  test('right turn rotates smoothly to the new course', () => {
    const north = drive({ n: 0, e: 0 }, 0, 10, 10, 0);
    const turned = run([{ coordinate: at(0, 0), speed: 10, accuracy: 5, timestamp: 0 }, ...north]);
    assert.ok(turned.course !== null && angleBetween(turned.course, 0) < 2);

    const afterOneSecond = run(drive({ n: 100, e: 0 }, 90, 10, 1, 10_000), turned);
    // Rate-limited: a 90° turn can't complete in a single 1 s fix.
    assert.ok(afterOneSecond.course !== null && angleBetween(afterOneSecond.course, 0) <= 90);
    assert.ok(angleBetween(afterOneSecond.course!, 90) > 0);

    const settled = run(drive({ n: 100, e: 0 }, 90, 10, 8, 10_000), turned);
    assert.ok(settled.course !== null && angleBetween(settled.course, 90) < 3, `course=${settled.course}`);
  });

  test('U-turn ends pointing the other way without overshoot', () => {
    const north = run([{ coordinate: at(0, 0), speed: 10, accuracy: 5, timestamp: 0 }, ...drive({ n: 0, e: 0 }, 0, 10, 10, 0)]);
    const back = run(drive({ n: 100, e: 0 }, 180, 10, 10, 10_000), north);
    assert.ok(back.course !== null && angleBetween(back.course, 180) < 3, `course=${back.course}`);
  });

  test('holds the course while stopped with GPS jitter (no 180° flip)', () => {
    const moving = run([{ coordinate: at(0, 0), speed: 10, accuracy: 5, timestamp: 0 }, ...drive({ n: 0, e: 0 }, 0, 10, 10, 0)]);
    const held = moving.course!;
    const jitter: CourseInput[] = [];
    for (let i = 1; i <= 60; i++) {
      // ±12 m jitter along the road, including backwards.
      const offset = i % 2 === 0 ? -12 : 12;
      jitter.push({ coordinate: at(100 + offset, (i % 3) - 1), speed: 0.4, accuracy: 8, timestamp: 10_000 + i * 1000 });
    }
    const stopped = run(jitter, moving);
    assert.equal(stopped.isMoving, false);
    assert.ok(angleBetween(stopped.course!, held) < 1, `held=${held} now=${stopped.course}`);
  });

  test('poor accuracy never changes the course', () => {
    const moving = run([{ coordinate: at(0, 0), speed: 10, accuracy: 5, timestamp: 0 }, ...drive({ n: 0, e: 0 }, 0, 10, 10, 0)]);
    const noisy = run(drive({ n: 100, e: 0 }, 90, 10, 5, 10_000, { accuracy: 60 }), moving);
    assert.ok(angleBetween(noisy.course!, moving.course!) < 0.001);
  });

  test('out-of-order fixes are ignored', () => {
    const moving = run([{ coordinate: at(0, 0), speed: 10, accuracy: 5, timestamp: 0 }, ...drive({ n: 0, e: 0 }, 0, 10, 10, 0)]);
    const stale = updateCourse(moving, { coordinate: at(-500, 0), speed: 10, accuracy: 5, timestamp: 5_000 }, MATH);
    assert.equal(stale, moving);
  });

  test('a slow crawl does not count as moving', () => {
    const state = run([{ coordinate: at(0, 0), speed: 1, accuracy: 5, timestamp: 0 }, ...drive({ n: 0, e: 0 }, 45, 1, 20, 0)]);
    assert.equal(state.isMoving, false);
    assert.equal(state.course, null);
  });
});
