/**
 * The Customer booking card's one stable height (RidePlannerSheet and
 * DeliveryPlannerSheet). The card sits fixed at the bottom of CustomerHome
 * with its top edge at roughly 57% of the screen, so it takes about the
 * lower 43%, matching the booking-screen reference. Content that doesn't
 * fit scrolls inside the card; the card itself never grows, shrinks or
 * moves with map gestures or with async content (route, fares, vehicles).
 *
 * Pure and import-free so it can be unit tested with `node --test`.
 */

/** Share of the screen height the card occupies (its top edge at ~57%). */
export const BOOKING_CARD_SCREEN_FRACTION = 0.43;
/** Smallest card height (pt), so short screens still show the core controls without scrolling to Request. */
export const BOOKING_CARD_MIN_HEIGHT = 320;
/** Largest share of the screen the card may take, so the map always keeps a usable area on short screens. */
export const BOOKING_CARD_MAX_SCREEN_FRACTION = 0.6;

/** Card height in points for a window of `screenHeight` points (includes the bottom safe-area padding, which the card draws inside itself). */
export function bookingCardHeight(screenHeight: number): number {
  if (!Number.isFinite(screenHeight) || screenHeight <= 0) return BOOKING_CARD_MIN_HEIGHT;
  const preferred = screenHeight * BOOKING_CARD_SCREEN_FRACTION;
  const ceiling = screenHeight * BOOKING_CARD_MAX_SCREEN_FRACTION;
  return Math.round(Math.min(Math.max(preferred, BOOKING_CARD_MIN_HEIGHT), ceiling));
}
