/**
 * NavigationProvider — the engine's single mount point.
 *
 * Responsibility: own the lifecycle of engine-wide singletons that must
 * exist exactly once for the whole app (the one GPS watcher per the Bible's
 * "GPS Engine — One GPS watcher. Never five.", the NavigationEventBus, and
 * eventually the reroute/off-route watcher). It does NOT own navigation
 * state — that stays in `useNavigationStore` (see NavigationStore.ts), which
 * any component can read directly without needing this provider in its
 * ancestor tree.
 *
 * Mounted once at the app root (see app/_layout.tsx). Subscribes to
 * `GPSManager`'s existing event bus (`onFix`/`onStatusChange`) and forwards
 * every fix/status change into `NavigationStore` via `setGpsFix`/
 * `setGpsStatus` (Architecture.md's Rollout plan step 4) — this is
 * `NavigationStore.driverLocation`/`heading`/`speed`/`gpsState` becoming
 * live for the first time.
 *
 * Deliberately does NOT call `GPSManager.acquire`/`start`/`applyScenario`:
 * it only *listens*. The driver screens already own GPS acquisition via
 * `acquire('foreground', 'driverBestNavigation')`/`release()` — this
 * provider piggybacks on whatever fixes are already flowing rather than
 * creating a second, redundant standing subscription or fighting a screen's
 * own accuracy profile via a competing `applyScenario` call (an explicit
 * scope cut for this pass — see Architecture.md's Rollout plan step 4 note).
 *
 * Phase 7 additionally makes this the one place that keeps live route
 * progress current (Bible: "Remaining distance", "ETA", "Route progress")
 * and checks for off-route drift (Bible: "Rerouting... moved 30 meters? ...
 * off route? ... fetch") — both via `RouteProgressTracker`, on every fix
 * while a route and a driver position both exist. This mirrors the GPS
 * forwarding above: same listener, same "only reacts to what's already
 * flowing" shape, no new subscription.
 *
 * Phase 7F (performance): the fix + progress publish is one store commit
 * (`RouteProgressTracker.applyGpsFixWithProgress`) instead of two, when a
 * route is active — see that function's own doc.
 *
 * Phase 9B additionally makes this the one place that resolves
 * `NavigationState.actor` from the user's active role (`userStore.role`)
 * and routes each incoming fix accordingly: `actor === 'driver'` keeps
 * the existing `driverLocation`/route-progress/reroute pipeline exactly as
 * before; `actor === 'customer'` instead publishes to `customerLocation`
 * only (`setCustomerGpsFix` — no route-progress/reroute, which are
 * meaningless for a Customer's own position). This is the "integration
 * boundary" `types.ts`'s own `NavigationActor` doc comment already named as
 * where a `UserRole` -> `NavigationActor` mapping belongs, not a new
 * dependency direction — this provider already sits between the app root
 * and the engine, and is the only place actor is resolved. Still exactly
 * one `GPSManager.onFix` subscription; only where a fix's data ends up
 * changed based on who it belongs to.
 */

import React, { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { calculateDistanceMeters } from '@/lib/distance';
import { calculateBearing, matchToleranceMeters, matchToPath, snapToPath } from '@/lib/routeSnapping';
import { useUserStore } from '@/state';
import { INITIAL_COURSE_STATE, updateCourse, type CourseMath, type CourseState } from '../CourseFilter';
import * as GPSManager from '../GPSManager';
import { NavigationMode } from '../NavigationModes';
import { navigationEventBus, type NavigationEventBus } from '../NavigationEvents';
import { useNavigationStore } from '../NavigationStore';
import {
  completeReroute,
  INITIAL_OFF_ROUTE_STATE,
  OFF_ROUTE_BEARING_TOLERANCE_DEG,
  offRouteThresholdMeters,
  updateOffRoute,
  type OffRouteState,
} from '../OffRouteMonitor';
import { routeMatchingPath } from '../RouteEngine';
import { applyGpsFixWithProgress, rerouteFromRawPosition } from '../RouteProgressTracker';
import type { GPSFix } from '../types';

/**
 * Dev-only transition visibility (Phase 5.5B, Task 2: "Log every transition
 * in development mode"). Subscribes to the same `navigationEventBus` every
 * `NavigationStore` mode-transition action already emits on — no new event,
 * no store change — so every accepted/rejected transition from any screen
 * is visible in the Metro log without instrumenting each call site.
 */
function logTransitionsInDev(): () => void {
  if (!__DEV__) return () => {};
  const unsubscribeChanged = navigationEventBus.on('MODE_CHANGED', (event) => {
    console.log(`[NavigationStore] ${event.payload.previous} -> ${event.payload.next}`);
  });
  const unsubscribeRejected = navigationEventBus.on('TRANSITION_REJECTED', (event) => {
    console.log(`[NavigationStore] rejected: ${event.payload.from} -> ${event.payload.attempted}`);
  });
  return () => {
    unsubscribeChanged();
    unsubscribeRejected();
  };
}

/** The shared distance/bearing implementations CourseFilter steers by. */
const COURSE_MATH: CourseMath = {
  distanceMeters: (a, b) => calculateDistanceMeters(a.latitude, a.longitude, b.latitude, b.longitude),
  bearingDegrees: calculateBearing,
};

interface NavigationEngineContextValue {
  eventBus: NavigationEventBus;
}

const NavigationEngineContext = createContext<NavigationEngineContextValue | null>(null);

export interface NavigationProviderProps {
  children: ReactNode;
}

export function NavigationProvider({ children }: NavigationProviderProps) {
  // Caller-owned state for the pure engine modules fed once per fix:
  // CourseFilter (direction of travel), road matching (last matched segment,
  // for continuity) and OffRouteMonitor (deviation counter, in-flight guard,
  // cooldown). Plain refs — none of this is rendered.
  const courseStateRef = useRef<CourseState>(INITIAL_COURSE_STATE);
  const matchRef = useRef<{ routeId: string | null; segmentIndex: number | null }>({ routeId: null, segmentIndex: null });
  const offRouteStateRef = useRef<OffRouteState>(INITIAL_OFF_ROUTE_STATE);

  // Resolves NavigationState.actor from the user's active role. 2Go's
  // legacy UserRole ('passenger'/'driver') is distinct from
  // NavigationActor ('customer'/'driver') by design (see types.ts) —
  // this is that one mapping, reactive so a mid-session role switch
  // (RoleSwitcher) immediately changes which store field this provider's
  // onFix listener below writes into.
  const userRole = useUserStore((state) => state.role);
  useEffect(() => {
    useNavigationStore.getState().setActor(userRole === 'driver' ? 'driver' : 'customer');
  }, [userRole]);

  useEffect(() => {
    // Phase 7R.9 (GPS seed restoration): before this effect existed, every
    // driver screen called `Location.getCurrentPositionAsync()` itself,
    // synchronously seeding its own `driverLocation` state before ever
    // depending on `watchPositionAsync`'s first callback (see `bae3beb`,
    // the pre-Navigation-Engine baseline). That guarantee was lost when
    // `driverLocation` moved to `NavigationStore`, owned exclusively by this
    // provider's `onFix` listener below — a passive register-and-wait with
    // no fallback for a fix that already exists by the time this provider
    // starts caring (e.g. the driver was already online and GPS was already
    // flowing before this listener was registered). `GPSManager.getLastFix()`
    // is a synchronous read of the cache GPSManager already maintains — not
    // a new subscription, not a direct `expo-location` call, not a second
    // GPS owner — so this restores the old immediate-availability guarantee
    // without changing GPS ownership.

    // Routes one fix to the correct store field for whichever actor this
    // device currently is — the one branch point Phase 9B added. A Customer
    // fix stops here: route-progress/reroute only mean something for the
    // Driver's own position against an active route.
    function applyFixForActor(fix: GPSFix): void {
      if (useNavigationStore.getState().actor === 'customer') {
        useNavigationStore.getState().setCustomerGpsFix(fix);
        return;
      }

      // Performance optimization (Phase 7F): when a route is already active,
      // publish the fix and its route progress in ONE store commit
      // (`applyGpsFixWithProgress`) instead of two separate ones
      // (`setGpsFix` then `applyRouteProgress`) — same final state, half the
      // synchronous store-subscriber notifications per tick (see
      // `RouteProgressTracker.applyGpsFixWithProgress`'s own doc). `route`
      // is read before applying the fix since a fix never changes it.
      const { route: routeBeforeFix, mode } = useNavigationStore.getState();
      const matchingPath = routeBeforeFix ? routeMatchingPath(routeBeforeFix) : null;

      // Filtered course for course-up navigation (CourseFilter.ts) — only
      // while a trip is being navigated. Outside one the filter restarts, so
      // a new trip never inherits a stale direction from an earlier one.
      let course: number | null | undefined;
      if (mode === NavigationMode.IDLE || mode === NavigationMode.OFFLINE) {
        courseStateRef.current = INITIAL_COURSE_STATE;
      } else {
        const routeBearing = matchingPath ? snapToPath(fix.coordinate, matchingPath)?.segmentBearing : null;
        courseStateRef.current = updateCourse(
          courseStateRef.current,
          { ...fix, routeBearing },
          COURSE_MATH
        );
        course = courseStateRef.current.course;
      }

      if (!routeBeforeFix || !matchingPath) {
        matchRef.current = { routeId: null, segmentIndex: null };
        useNavigationStore.getState().setGpsFix(fix, course);
        return;
      }

      // Road matching, done once here for every consumer: show the driver on
      // the planned route only when the raw fix is close to it (accuracy-
      // aware) and travelling its way; otherwise show the real position.
      if (matchRef.current.routeId !== routeBeforeFix.id) {
        matchRef.current = { routeId: routeBeforeFix.id, segmentIndex: null };
      }
      const wasMatched = matchRef.current.segmentIndex !== null;
      const match = matchToPath(fix.coordinate, matchingPath, {
        maxDistanceM: matchToleranceMeters(fix.accuracy, wasMatched),
        course: course ?? null,
        previousSegmentIndex: matchRef.current.segmentIndex,
      });
      matchRef.current = { routeId: routeBeforeFix.id, segmentIndex: match?.segmentIndex ?? null };
      applyGpsFixWithProgress(fix, routeBeforeFix, match?.position ?? fix.coordinate, course);

      // Off-route detection on the RAW fix against the detailed route: on
      // route = some segment within the accuracy-aware threshold pointing
      // the way the driver is moving (direction only checked while moving).
      const isMoving = courseStateRef.current.isMoving;
      const onRoute =
        matchToPath(fix.coordinate, matchingPath, {
          maxDistanceM: offRouteThresholdMeters(fix.accuracy),
          course: isMoving ? (course ?? null) : null,
          maxBearingDiffDeg: OFF_ROUTE_BEARING_TOLERANCE_DEG,
          previousSegmentIndex: match?.segmentIndex ?? null,
        }) !== null;
      const decision = updateOffRoute(offRouteStateRef.current, {
        routeId: routeBeforeFix.id,
        timestamp: fix.timestamp,
        accuracy: fix.accuracy,
        isMoving,
        onRoute,
      });
      offRouteStateRef.current = decision.state;
      if (decision.reroute) {
        void rerouteFromRawPosition(fix.coordinate, routeBeforeFix, mode).finally(() => {
          offRouteStateRef.current = completeReroute(offRouteStateRef.current);
        });
      }
    }

    const cachedFix = GPSManager.getLastFix();
    if (cachedFix) {
      applyFixForActor(cachedFix);
    }

    const unsubscribeFix = GPSManager.onFix(applyFixForActor);
    const unsubscribeStatus = GPSManager.onStatusChange((status) => {
      useNavigationStore.getState().setGpsStatus(status);
    });
    
    // Listen for the provisional bootstrap position to show a marker quickly,
    // but without marking GPS readiness or feeding navigation/route decisions.
    const unsubscribeApproximate = GPSManager.onApproximateFix((fix) => {
      if (useNavigationStore.getState().actor === 'customer') {
        useNavigationStore.setState({ customerLocation: fix.coordinate });
      } else {
        useNavigationStore.getState().setDriverLocation(fix.coordinate, fix.heading);
      }
    });

    return () => {
      unsubscribeFix();
      unsubscribeStatus();
      unsubscribeApproximate();
    };
  }, []);

  useEffect(() => logTransitionsInDev(), []);

  const value = useMemo<NavigationEngineContextValue>(
    () => ({
      eventBus: navigationEventBus,
    }),
    []
  );

  return (
    <NavigationEngineContext.Provider value={value}>{children}</NavigationEngineContext.Provider>
  );
}

/** Internal accessor for the engine's singletons — not for screen use. */
export function useNavigationEngineContext(): NavigationEngineContextValue {
  const ctx = useContext(NavigationEngineContext);
  if (!ctx) {
    throw new Error('useNavigationEngineContext must be used within a <NavigationProvider>');
  }
  return ctx;
}
