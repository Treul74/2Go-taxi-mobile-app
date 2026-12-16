/**
 * RouteProgressTracker — turns live GPS ticks into `NavigationStore.progress`
 * updates and, when warranted, a re-route (Bible: "Remaining distance",
 * "ETA", "Route progress", "Rerouting").
 *
 * Purely orchestration, same module shape as `RouteEngine.ts`/`CameraController.ts`
 * (plain functions, reaches `useNavigationStore.getState()` directly, no
 * React) — the actual math lives in `RouteEngine.computeRouteProgress`,
 * `routeSnapping.matchToPath` and `OffRouteMonitor`; this file's only job is calling them at the right time
 * and publishing the result. `NavigationProvider` is the intended (and, as
 * of this pass, only) caller, once per accepted GPS fix while a route and a
 * driver position both exist.
 */

import { navigationEventBus } from './NavigationEvents';
import type { NavigationMode } from './NavigationModes';
import { buildRerouteRequest, isRerouteResponseCurrent } from './OffRouteMonitor';
import { computeRouteProgress, fetchRoute } from './RouteEngine';
import { useNavigationStore } from './NavigationStore';
import type { GPSFix, LatLng, RouteData } from './types';

/** Computes progress for `position` along `route` and publishes it into the store. Safe to call on every qualifying GPS tick — `computeRouteProgress` is pure/cheap (snap-to-path + arithmetic, no network). */
export function applyRouteProgress(position: LatLng, route: RouteData): void {
  useNavigationStore.getState().setRouteProgress(computeRouteProgress(position, route));
}

/**
 * Performance optimization (Phase 7F): the synchronous, once-per-GPS-tick
 * twin of calling `NavigationStore.setGpsFix(fix)` then
 * `applyRouteProgress(fix.coordinate, route)` separately — publishes both in
 * one store commit via `setGpsFixWithProgress`.
 *
 * `displayLocation` is the position the map shows: the fix matched onto
 * the route when it is really on it, otherwise the raw fix
 * (`routeSnapping.matchToPath`, run once by `NavigationProvider`). The
 * raw fix itself is stored separately as `driverRawLocation`. Progress is
 * computed from the raw fix against the detailed route path.
 */
export function applyGpsFixWithProgress(fix: GPSFix, route: RouteData, displayLocation: LatLng, course?: number | null): void {
  useNavigationStore.getState().setGpsFixWithProgress(fix, computeRouteProgress(fix.coordinate, route), displayLocation, course);
}

/**
 * Requests a new route for a confirmed deviation (see `OffRouteMonitor`)
 * from the driver's raw GPS position to the active route's own destination,
 * and applies it only if it is still current when it returns.
 *
 * - The destination comes from the route being replaced, so the trip's
 *   pickup/drop-off never changes; mode and trip state are not touched.
 * - A reply is discarded if the active route or navigation leg changed
 *   while it was in flight (`isRerouteResponseCurrent`).
 * - On success: the new route, route progress, remaining distance, ETA and
 *   current instruction are published together; the camera keeps its
 *   current mode/follow state (`setRoute` does not change either).
 *
 * Resolves to whether a new route was applied. Network errors are swallowed
 * (dev-logged): a failed reroute keeps the current route, and the monitor
 * will try again after its cooldown if the driver is still off route.
 */
export async function rerouteFromRawPosition(rawPosition: LatLng, route: RouteData, mode: NavigationMode): Promise<boolean> {
  const request = buildRerouteRequest(rawPosition, route, mode);
  try {
    const fresh = await fetchRoute(request.origin, request.destination, { forceRefresh: true });
    const state = useNavigationStore.getState();
    if (!fresh || !isRerouteResponseCurrent(request, { routeId: state.route?.id ?? null, mode: state.mode })) {
      return false;
    }
    state.setRoute(fresh);
    // Progress from the newest raw position, so distance/ETA/step are right
    // the moment the new route appears instead of one fix later.
    applyRouteProgress(useNavigationStore.getState().driverRawLocation ?? request.origin, fresh);
    navigationEventBus.emit('ROUTE_RECALCULATED', { routeId: fresh.id, reason: 'off-route' });
    return true;
  } catch (error) {
    if (__DEV__) {
      console.warn('[RouteProgressTracker] reroute fetch failed, keeping current route', error);
    }
    return false;
  }
}
