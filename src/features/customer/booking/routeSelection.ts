/**
 * Identity of the Customer's current pickup/drop-off selection, shared by
 * RidePlannerSheet and DeliveryPlannerSheet for their route fetch.
 *
 * Coordinates are rounded to 4 decimals (~11 m), so live-GPS drift of a
 * tracked pickup doesn't re-fetch the route on every fix. A route response
 * is applied only if the selection it was requested for is still the
 * current one, so a slow earlier response can never overwrite a newer
 * selection (route state or camera fit).
 *
 * Pure and import-free so it can be unit tested with `node --test`.
 */

interface Point {
  latitude: number;
  longitude: number;
}

/** Rounded key for one location, or null when it isn't set. */
export function locationKey(location: Point | null | undefined): string | null {
  return location ? `${location.latitude.toFixed(4)},${location.longitude.toFixed(4)}` : null;
}

/** Key for a pickup + drop-off pair. */
export function routeSelectionKey(pickup: Point | null | undefined, destination: Point | null | undefined): string {
  return `${locationKey(pickup)}|${locationKey(destination)}`;
}

/** Whether a route requested for `requestKey` still matches the current selection. */
export function isCurrentRouteSelection(
  requestKey: string,
  pickup: Point | null | undefined,
  destination: Point | null | undefined
): boolean {
  return requestKey === routeSelectionKey(pickup, destination);
}
