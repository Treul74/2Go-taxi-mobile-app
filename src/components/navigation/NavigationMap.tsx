import { Map } from '@/components/map/Map';
import type { MapProps } from '@/components/map/Map';
import { formatManeuverDistance } from '@/lib/distance';
import {
  attachMap,
  setChrome,
  setViewportSize,
  type CameraControllerMapHandle,
} from '@/navigation/NavigationEngine/CameraController';
import { useNavigation } from '@/navigation/NavigationEngine/hooks/useNavigation';
import {
  useActiveRoute,
  useCameraState,
  useCourse,
  useDriverLocation,
  useHeading,
  useBearing,
  useNavigationMode,
  useOverviewRoute,
  usePickupDestination,
} from '@/navigation/NavigationEngine/NavigationHooks';
import { NavigationMode } from '@/navigation/NavigationEngine/NavigationModes';
import type { LatLng, EdgePadding } from '@/navigation/NavigationEngine/types';
import { useUserStore } from '@/state';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/** Bible: "a floating 'Recenter' button appears... after inactivity (for
 * example, 5-10 seconds)... the camera smoothly returns to FOLLOW_DRIVER" —
 * a starting value within that window, not a measured one (no device
 * available to tune it in this pass). */
const FREE_EXPLORE_AUTO_RECENTER_MS = 7000;

export interface NavigationMapProps {
  mapType?: MapProps['mapType'];
  /** Rendered in an absolute-fill layer on top of the map — e.g. `NavigationHUD`, `NavigationBottomCard`, `NavigationArrivalCard`. */
  children?: React.ReactNode;
}

/** `NavigationState.pickup`/`destination` are plain coordinates (no address) — `Map`'s props want its `Location` shape, so this fills the required field with an empty string rather than a fake address. */
function toMapLocation(point: LatLng): NonNullable<MapProps['pickup']> {
  return { latitude: point.latitude, longitude: point.longitude, address: '' };
}

/**
 * The engine's map component (Bible: `<NavigationMap mode="pickup" />` —
 * "screens simply say ... and the engine does everything"). Every prop a
 * navigation screen would otherwise have to plumb through by hand (pickup,
 * destination, driver position/heading, route polyline, whether to show
 * the car marker or the turn-by-turn arrow) is instead read straight from
 * `NavigationStore` — a screen just renders `<NavigationMap />`.
 *
 * Reuses the existing `Map` component (`src/components/map/`) rather than
 * mounting `react-native-maps`/`@react-google-maps/api` a second time —
 * that component already owns marker/polyline/H3-grid rendering across
 * both platforms (AGENTS.md: "Keep the Map.native.tsx / Map.web.tsx /
 * Map.tsx split"). `disableInternalCamera` is passed so `Map`'s own
 * built-in camera-follow/auto-fit effects stand down — `CameraController`
 * is the only thing that moves the camera from here on, wired via
 * `attachMap`/`detachMap`/`setViewportSize` (see `CameraController.ts`'s
 * own TODO note, which named this component as its integration point).
 *
 * No business logic: every prop passed to `Map` is either read directly
 * from a `NavigationHooks` selector or a pure type/shape adapter between
 * `NavigationState`'s vocabulary and `Map`'s existing prop shape (e.g.
 * `toMapLocation`, the `routeSteps` mapping below) — no decisions are made
 * here that the engine hasn't already made.
 */
/**
 * `Map`'s own exposed ref shape (`Map.native.tsx`'s `useImperativeHandle`) —
 * `animateCamera(camera, duration?: number)`, a bare duration in ms, NOT
 * `CameraControllerMapHandle`'s `{ duration }` options object. The two
 * types look similar but aren't the same contract; keeping this as its own
 * local type (instead of reusing `CameraControllerMapHandle` here, which a
 * past pass did) is what makes the adapter below's `options.duration`
 * unwrap type-check honestly instead of silently asserting past a mismatch.
 */
interface MapCameraRef {
  animateCamera?: (camera: Parameters<CameraControllerMapHandle['animateCamera']>[0], duration?: number) => void;
}

export function NavigationMap({ mapType, children }: NavigationMapProps) {
  const mapRef = useRef<MapCameraRef | null>(null);
  const [mapPadding, setMapPadding] = useState<EdgePadding | undefined>(undefined);

  const mode = useNavigationMode();
  const { pickup, destination } = usePickupDestination();
  const driverLocation = useDriverLocation();
  const heading = useHeading();
  const course = useCourse();
  const route = useActiveRoute();
  const overviewRoute = useOverviewRoute();
  const navigation = useNavigation();
  const cameraState = useCameraState();
  const cameraBearing = useBearing();
  const safeAreaInsets = useSafeAreaInsets();
  const role = useUserStore((s) => s.role);

  useEffect(() => {
    const detach = attachMap({
      // `Map.web.tsx` doesn't forward an `animateCamera` method (no
      // react-native-maps equivalent exists there) — guarded so
      // CameraController's calls are a safe no-op on web instead of a
      // crash, leaving `Map`'s own web camera behaviour as today's
      // fallback rather than this component requiring a web rewrite.
      //
      // `options.duration` is unwrapped here (Phase 9D camera runtime
      // cleanup): `Map`'s exposed `animateCamera` takes a bare
      // `duration?: number`, not CameraController's `{ duration }` options
      // object — passing `options` through as-is silently double-wrapped it
      // (`Map.native.tsx` would build `{ duration: options }` for the real
      // native call), so every CameraController-driven animation duration
      // was reaching the map wrong regardless of what CameraController.ts
      // itself computed. `app/(tabs)/navigate.tsx` was never affected (it
      // calls `Map`'s ref directly with a bare number already) — this fix
      // is scoped to this adapter, not `Map.native.tsx`'s contract.
      animateCamera: (camera, options) => {
        mapRef.current?.animateCamera?.(camera, options.duration);
      },
      setPadding: (padding) => setMapPadding(padding),
    });
    return detach;
  }, []);

  // Reports real safe-area insets so AutoFitEngine's fit-style shots
  // (PREVIEW/MATCHING/TRIP_COMPLETED/FIT_ROUTE/OVERVIEW) stop assuming a
  // flat guess. `bottomSheetHeight`/`navigationBannerHeight` are left at
  // their defaults this pass — no mode this component's current host
  // screens reach reads chrome-aware padding for those yet (see
  // Architecture.md/audit notes), so measuring them would have no visible
  // effect and isn't worth the extra onLayout plumbing until one does.
  useEffect(() => {
    setChrome({ safeArea: safeAreaInsets });
  }, [safeAreaInsets.top, safeAreaInsets.right, safeAreaInsets.bottom, safeAreaInsets.left]);

  const handleLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setViewportSize({ width, height });
  };

  // Gesture-to-free-explore + automatic return to follow (Bible's closing
  // "Camera State Manager" section): a real user pan/pinch drops the camera
  // into FREE_EXPLORE (CameraController stands down — see its
  // computeTargetPose); after inactivity it smoothly resumes following.
  // Keyed strictly to onPanDrag (fires only on genuine touch, never from
  // CameraController's own animateCamera calls) rather than any store
  // subscription — GPS ticks update the store ~1/sec regardless of user
  // activity, so resetting this timer from a store change would mean it
  // never fires while the driver is simply moving.
  const freeExploreTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleUserGesture = useCallback(() => {
    navigation.enterFreeExplore();
    if (freeExploreTimeoutRef.current) clearTimeout(freeExploreTimeoutRef.current);
    freeExploreTimeoutRef.current = setTimeout(() => {
      navigation.recenter();
      freeExploreTimeoutRef.current = null;
    }, FREE_EXPLORE_AUTO_RECENTER_MS);
  }, [navigation]);

  // Clears the pending auto-recenter if cameraState leaves FREE_EXPLORE any
  // other way (a manual Recenter tap, a mode transition, unmount) — avoids
  // a stale timer firing a redundant recenter() after the user already left
  // free-explore some other way.
  useEffect(() => {
    if (cameraState !== 'FREE_EXPLORE' && freeExploreTimeoutRef.current) {
      clearTimeout(freeExploreTimeoutRef.current);
      freeExploreTimeoutRef.current = null;
    }
  }, [cameraState]);

  useEffect(() => {
    return () => {
      if (freeExploreTimeoutRef.current) clearTimeout(freeExploreTimeoutRef.current);
    };
  }, []);

  // The turn-by-turn arrow is the Driver's own navigation indicator only — a
  // Customer tracking the same trip keeps the vehicle marker.
  const navigationArrowMode =
    role === 'driver' &&
    (mode === NavigationMode.DRIVER_TO_PICKUP || mode === NavigationMode.TRIP_IN_PROGRESS);
  // While following, CameraController rotates the map course-up (camera
  // bearing = heading), so the arrow stays pointing to the top of the screen
  // instead of being rotated by a second, separately-computed heading.
  const navigationArrowUpright = navigationArrowMode && cameraState === 'FOLLOW_DRIVER';
  // Outside follow, the Driver's arrow points along the same filtered course
  // the follow camera uses (falling back to the raw heading until one exists).
  const markerHeading = role === 'driver' ? (course ?? heading ?? 0) : (heading ?? 0);

  const routeSteps = useMemo<MapProps['routeSteps']>(() => {
    if (!route) return undefined;
    return route.steps.map((step) => ({
      instruction: step.instruction,
      distance: { text: formatManeuverDistance(step.distanceMeters), value: step.distanceMeters },
      duration: { text: `${Math.round(step.durationSeconds / 60)} min`, value: step.durationSeconds },
      startLocation: step.startLocation,
      endLocation: step.endLocation,
      maneuver: step.maneuver,
    }));
  }, [route]);

  return (
    <View style={StyleSheet.absoluteFill} onLayout={handleLayout}>
      <Map
        ref={mapRef}
        pickup={pickup ? toMapLocation(pickup) : undefined}
        destination={destination ? toMapLocation(destination) : undefined}
        driverLocation={driverLocation ?? undefined}
        driverHeading={markerHeading}
        cameraBearing={cameraBearing ?? 0}
        showRoute={!!route}
        routeCoordinates={route?.path ?? []}
        overviewRouteCoordinates={overviewRoute?.path ?? []}
        routeSteps={routeSteps}
        navigationArrowMode={navigationArrowMode}
        navigationArrowUpright={navigationArrowUpright}
        isDriverOwnMap={role === 'driver'}
        mapType={mapType}
        autoFollowDriver={false}
        disableInternalCamera
        mapPadding={mapPadding}
        onPanDrag={handleUserGesture}
        // `Map`'s own zoom +/- buttons drive the camera directly via its
        // ref, bypassing CameraController — never requested here (Phase 6B:
        // "CameraController must be the ONLY camera owner"). CameraController
        // has no manual zoom-override action today (see
        // NavigationControls.tsx's doc comment); a future pass can add a
        // `NavigationControls` zoom button wired through it instead.
      />
      {children && <View style={StyleSheet.absoluteFill}>{children}</View>}
    </View>
  );
}
