/**
 * Tests for the fixed Customer booking card (bookingCardLayout.ts), the
 * route-selection stale-response guard (routeSelection.ts), and a source
 * contract that keeps map gestures from ever driving the booking card or
 * the floating buttons again. Uses Node's built-in test runner (node:test);
 * there is no React Native renderer in this project's test setup, so the
 * gesture decoupling is checked on the source itself.
 *
 * Run: node --test --experimental-strip-types src/features/customer/booking/__tests__/bookingCard.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BOOKING_CARD_MAX_SCREEN_FRACTION,
  BOOKING_CARD_MIN_HEIGHT,
  BOOKING_CARD_SCREEN_FRACTION,
  bookingCardHeight,
} from '../bookingCardLayout.ts';
import { isCurrentRouteSelection, locationKey, routeSelectionKey } from '../routeSelection.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (relative: string) => readFileSync(join(here, relative), 'utf8');

describe('bookingCardHeight — one stable responsive height', () => {
  test('typical phone: top edge at ~57% of the screen (card ~43%)', () => {
    const screen = 844;
    const height = bookingCardHeight(screen);
    assert.equal(height, Math.round(screen * BOOKING_CARD_SCREEN_FRACTION));
    const topEdge = (screen - height) / screen;
    assert.ok(topEdge > 0.56 && topEdge < 0.58);
  });

  test('large phone scales with the screen', () => {
    assert.equal(bookingCardHeight(932), Math.round(932 * BOOKING_CARD_SCREEN_FRACTION));
  });

  test('small phone keeps a usable minimum height', () => {
    assert.equal(bookingCardHeight(667), BOOKING_CARD_MIN_HEIGHT);
  });

  test('very short window (landscape / split screen) never takes more than the maximum share', () => {
    assert.equal(bookingCardHeight(400), Math.round(400 * BOOKING_CARD_MAX_SCREEN_FRACTION));
  });

  test('height depends on the window only, so it is identical before, during and after map gestures', () => {
    const before = bookingCardHeight(844);
    for (let i = 0; i < 100; i++) assert.equal(bookingCardHeight(844), before);
  });

  test('invalid window height falls back to the minimum', () => {
    assert.equal(bookingCardHeight(0), BOOKING_CARD_MIN_HEIGHT);
    assert.equal(bookingCardHeight(Number.NaN), BOOKING_CARD_MIN_HEIGHT);
  });
});

describe('routeSelection — only the latest route response may land', () => {
  const pickupA = { latitude: -15.4167, longitude: 28.2833 };
  const destA = { latitude: -15.39, longitude: 28.32 };
  const destB = { latitude: -15.45, longitude: 28.25 };

  test('a response for the current selection is applied', () => {
    const key = routeSelectionKey(pickupA, destA);
    assert.equal(isCurrentRouteSelection(key, pickupA, destA), true);
  });

  test('a stale response (drop-off changed while it was in flight) is ignored', () => {
    const staleKey = routeSelectionKey(pickupA, destA);
    assert.equal(isCurrentRouteSelection(staleKey, pickupA, destB), false);
  });

  test('a stale response (pickup changed) is ignored', () => {
    const staleKey = routeSelectionKey(pickupA, destA);
    const movedPickup = { latitude: pickupA.latitude + 0.001, longitude: pickupA.longitude };
    assert.equal(isCurrentRouteSelection(staleKey, movedPickup, destA), false);
  });

  test('a response after the selection was cleared is ignored', () => {
    assert.equal(isCurrentRouteSelection(routeSelectionKey(pickupA, destA), pickupA, null), false);
  });

  test('GPS drift below ~11 m keeps the same selection (no refetch, no refit)', () => {
    const key = routeSelectionKey(pickupA, destA);
    const drift = { latitude: pickupA.latitude + 0.00002, longitude: pickupA.longitude + 0.00002 };
    assert.equal(isCurrentRouteSelection(key, drift, destA), true);
  });

  test('locationKey keeps the previous 4-decimal key format', () => {
    assert.equal(locationKey(pickupA), '-15.4167,28.2833');
    assert.equal(locationKey(null), null);
  });
});

describe('source contract — map gestures cannot move or resize the booking card', () => {
  const ride = read('../RidePlannerSheet.tsx');
  const delivery = read('../DeliveryPlannerSheet.tsx');
  const home = read('../../CustomerHome.tsx');

  for (const [name, source] of [
    ['RidePlannerSheet', ride],
    ['DeliveryPlannerSheet', delivery],
  ] as const) {
    test(`${name}: no map-drag prop, no height animation, no collapse to 6%`, () => {
      assert.doesNotMatch(source, /isMapDragging/);
      assert.doesNotMatch(source, /cardHeightAnim|Animated\.spring|'6%'/);
    });

    test(`${name}: fixed height from useBookingCardLayout, measured via onLayout`, () => {
      assert.match(source, /useBookingCardLayout\(\)/);
      assert.match(source, /onLayout=\{cardLayout\.onLayout\}/);
      assert.match(source, /height: cardLayout\.height/);
    });

    test(`${name}: content still scrolls inside the card`, () => {
      assert.match(source, /<ScrollView/);
      assert.match(source, /keyboardShouldPersistTaps="handled"/);
    });

    test(`${name}: no drag handle and no gesture handler on the card`, () => {
      assert.doesNotMatch(source, /w-12 h-1\.5 bg-gray-200 rounded-full/);
      assert.doesNotMatch(source, /PanResponder|GestureDetector/);
    });

    test(`${name}: route responses are guarded against stale selections`, () => {
      assert.match(source, /if \(!isCurrentRequest\(\)\) return;/);
    });
  }

  test('RidePlannerSheet: the Payment/Request row is pinned below the scroll area, always visible', () => {
    assert.ok(ride.indexOf('</ScrollView>') < ride.indexOf('onPress={handleBookRide}'));
  });

  test('DeliveryPlannerSheet: the Payment/order row is pinned below the scroll area, always visible', () => {
    assert.ok(delivery.indexOf('</ScrollView>') < delivery.indexOf('onPress={handleGoToOrderForm}'));
  });

  test('RidePlannerSheet: Request and payment controls are still wired', () => {
    assert.match(ride, /onRequestRide/);
    assert.match(ride, /setShowPaymentModal\(true\)/);
  });

  test('DeliveryPlannerSheet: payment control and Stops action are still wired', () => {
    assert.match(delivery, /setShowPaymentModal\(true\)/);
    assert.match(delivery, /handleStopsPress/);
  });

  test('CustomerHome: planners get no map-drag prop', () => {
    assert.match(home, /<DeliveryPlannerSheet \/>/);
    assert.match(home, /<RidePlannerSheet onRequestRide=\{handleRequestRide\} \/>/);
  });

  test('CustomerHome: Back and Recenter positions never depend on map dragging', () => {
    const bottoms = home.match(/style=\{\{ bottom: [^}]+\}\}/g) ?? [];
    assert.equal(bottoms.length, 2);
    for (const style of bottoms) {
      assert.match(style, /floatingButtonsBottom/);
      assert.doesNotMatch(style, /Dragging/);
    }
    assert.doesNotMatch(home, /floatingButtonsBottom = [^;]*Dragging/);
  });

  test('CustomerHome: map gesture callbacks are only wired during an active trip', () => {
    assert.match(home, /onPanDrag=\{isActiveTrip \? handleMapDragStart : undefined\}/);
    assert.match(home, /onRegionChangeComplete=\{isActiveTrip \? handleMapDragEnd : undefined\}/);
  });

  test('CustomerHome: the internal markers-only fit cannot compete once both endpoints are selected', () => {
    assert.match(home, /bookingEndpointsSelected/);
    assert.match(home, /disableInternalCamera=\{engineOwnsCamera\}/);
  });
});
