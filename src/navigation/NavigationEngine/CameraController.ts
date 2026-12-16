/**
 * CameraController — the only owner of the Google Maps camera.
 *
 * Per the Bible ("Core Principles": "No individual screen should ever call
 * animateCamera()...") and AGENTS.md's "Camera Rules", every camera move in
 * the app must go through here. This module owns the one `animateCamera`
 * call site for the whole engine: it subscribes to `NavigationStore`, turns
 * (`mode`, `cameraState`, driver/customer position, heading, speed) into a
 * single target `CameraPose` per the Bible's per-mode camera table (see
 * Architecture.md "Camera profiles"), and applies it to whichever MapView
 * is currently attached — gated so routine GPS jitter never re-triggers an
 * animation (Bible: "No abrupt camera jumps... no shaking").
 *
 * Shape follows `GPSManager.ts`'s established convention: a plain,
 * dependency-light singleton (module state, not a class or a Zustand
 * store), not a React component/hook — consistent with the rest of the
 * codebase's engine-style modules (`src/core/spatialEngine.ts`,
 * `src/lib/google/mapsApi.ts`). The (not yet built) `NavigationMap`
 * component is the intended caller of `attachMap`/`detachMap`/
 * `setViewportSize`, wiring them to its underlying `MapView`'s
 * `onMapReady`/`onLayout`/unmount — see the TODO at the bottom of this file.
 *
 * Camera math lives in three other files, not here:
 *  - `CameraAnimation.ts` — generic, Bible-agnostic animation primitives
 *    (easing, thresholds, look-ahead, damping).
 *  - `NavigationMath.ts` — the Bible's concrete tables (dynamic zoom/pitch
 *    curves, bounds geometry).
 *  - `AutoFitEngine.ts` — every fit-style shot (Preview, Driver Accepted,
 *    Completed/Overview): what points to include and how UI chrome (safe
 *    area, bottom sheet, floating buttons, nav banner, map controls) turns
 *    into edge padding. This file no longer computes bounds/zoom itself for
 *    those modes — it calls into `AutoFitEngine.ts`, the same way it calls
 *    into `NavigationMath.ts`/`CameraAnimation.ts` for everything else.
 * This file's job is orchestration only: read the store, pick a mode's
 * `CameraProfile`, call the math, decide whether the result is worth
 * animating to, and make exactly one `animateCamera` call when it is.
 *
 * What this pass deliberately does NOT do (migrating the 7 screens that
 * still call `animateCamera`/`fitToCoordinates` directly onto this
 * controller): that mirrors how `GPSManager.ts` shipped standalone before
 * its own dedicated migration pass (Phase 3.5) moved every call site onto
 * it — see Architecture.md's Rollout plan, which lists that migration as a
 * separate future step, not part of building the controller itself.
 */

import { normalizeHeading } from '@/lib/mapAnimation';
import {
  isPreviewFitReady,
  previewEdgePadding,
  previewFitCorners,
  previewFitPoints,
  shouldRefitPreview,
  type PreviewFitInput,
} from './PreviewFit';
import { DEFAULT_CHROME, fitCompleted, fitPoints, fitPreview, mergeChromeIntoPadding, type AutoFitChrome } from './AutoFitEngine';
import {
  applyCameraDamping,
  ARRIVAL_DURATION,
  calculateAnimationDuration,
  calculateLookAheadDistance,
  calculateLookAheadPoint,
  calculateMovementThreshold,
  calculateRotationThreshold,
  interpolateBearing,
  lerp,
  MIN_PITCH,
  MIN_ZOOM,
  RECENTER_DURATION,
  shortestBearing,
  shouldAnimate,
  shouldRotate,
  type CameraAnimationState,
} from './CameraAnimation';
import { distanceMeters, dynamicPitchForMode, dynamicZoomForSpeed } from './NavigationMath';
import { NavigationMode } from './NavigationModes';
import { useNavigationStore } from './NavigationStore';
import type { CameraProfile, EdgePadding, LatLng, NavigationState } from './types';

// ---------------------------------------------------------------------------
// Camera profiles per mode — Architecture.md "Camera profiles (from the
// Bible, per mode)". Values quoted directly from that table where it gives
// one; where the Bible/table only describes behaviour qualitatively
// ("zoom in slightly", "—"), a concrete number is chosen and documented.
// ---------------------------------------------------------------------------

const CAMERA_PROFILES: Readonly<Record<NavigationMode, CameraProfile>> = {
  // No camera opinion before a trip is previewed / while offline — screens
  // are free to show whatever they want (e.g. a plain "my location" map).
  [NavigationMode.IDLE]: {
    rotationEnabled: false,
    pitch: MIN_PITCH,
    zoom: MIN_ZOOM,
    bearingSource: 'north',
    followAnchorRatio: 0.5,
    autoFit: false,
  },
  [NavigationMode.OFFLINE]: {
    rotationEnabled: false,
    pitch: MIN_PITCH,
    zoom: MIN_ZOOM,
    bearingSource: 'north',
    followAnchorRatio: 0.5,
    autoFit: false,
  },

  // "Automatically fit Pickup -> Destination -> Entire route. Vehicle
  // rotation OFF. Map rotation OFF. Pitch 0°. Bearing North."
  [NavigationMode.PREVIEW]: {
    rotationEnabled: false,
    pitch: 0,
    zoom: MIN_ZOOM, // unused fallback — autoFit computes the real zoom
    bearingSource: 'north',
    followAnchorRatio: 0.5,
    autoFit: true,
  },
  // "Shows pickup, destination, nearby drivers. Everything remains
  // visible." — nearby-driver candidates aren't tracked in NavigationState
  // yet, so this fits pickup + destination, same as PREVIEW.
  [NavigationMode.MATCHING]: {
    rotationEnabled: false,
    pitch: 0,
    zoom: MIN_ZOOM,
    bearingSource: 'north',
    followAnchorRatio: 0.5,
    autoFit: true,
  },

  // "Vehicle arrow fixed 68% down the screen. Road moves. Camera rotates...
  // Pitch 50°. Zoom 17.5. Bearing driver heading. Animation Smooth."
  [NavigationMode.DRIVER_TO_PICKUP]: {
    rotationEnabled: true,
    pitch: 50,
    zoom: 17.5,
    bearingSource: 'heading',
    followAnchorRatio: 0.68,
    autoFit: false,
  },

  // "Vehicle stops. Camera zooms slightly closer. Customer pin becomes
  // focus." No rotation/pitch value is given for a stopped vehicle, so the
  // camera settles flat and north-up rather than holding a driving tilt.
  [NavigationMode.ARRIVED_PICKUP]: {
    rotationEnabled: false,
    pitch: 30,
    zoom: 18.5,
    bearingSource: 'north',
    followAnchorRatio: 0.5,
    autoFit: false,
  },

  // "Vehicle always faces north. Road rotates underneath... Dynamic zoom
  // adjusts automatically based on speed." Pitch/zoom are both dynamic
  // (Bible: pitch 45-55°, zoom per the walking/city/highway/very-fast
  // table) — see NavigationMath.ts's dynamicPitchForMode/dynamicZoomForSpeed.
  [NavigationMode.TRIP_IN_PROGRESS]: {
    rotationEnabled: true,
    pitch: 'dynamic',
    zoom: 'dynamic',
    bearingSource: 'heading',
    followAnchorRatio: 0.68,
    autoFit: false,
  },

  // "Zoom slightly out. Destination highlighted." Rotation "slows" — modeled
  // as settling to north-up rather than continuing to track heading.
  [NavigationMode.ARRIVED_DROPOFF]: {
    rotationEnabled: false,
    pitch: 35,
    zoom: 16.5,
    bearingSource: 'north',
    followAnchorRatio: 0.5,
    autoFit: false,
  },

  // "Zoom out. Show both vehicle, destination." Same auto-fit shape as
  // Overview (cameraState 'OVERVIEW') — see `overviewFitPoints`.
  [NavigationMode.TRIP_COMPLETED]: {
    rotationEnabled: false,
    pitch: 0,
    zoom: MIN_ZOOM,
    bearingSource: 'north',
    followAnchorRatio: 0.5,
    autoFit: true,
  },
};

/** Matches Map.native.tsx's existing `fitToCoordinates` edge padding, kept as `chrome.extraPadding`'s default so auto-fit framing stays visually consistent with what the app already does for the same "pickup + destination" fit elsewhere, until a real NavigationHUD/TripBottomCard/MapControls reports actual chrome sizes via `setChrome`. */
const DEFAULT_EDGE_PADDING: EdgePadding = { top: 100, right: 50, bottom: 300, left: 50 };

/** Used only before the map has reported its real layout size (see `setViewportSize`) — still a valid viewport to fit against, just not the true one yet. */
const FALLBACK_VIEWPORT = { width: 375, height: 812 };

/** Below this zoom-level change, a routine follow tick isn't considered a meaningful zoom change (avoids re-animating on floating-point-scale speed noise). */
const ZOOM_CHANGE_EPSILON = 0.05;

/**
 * Exponential damping rate (see `CameraAnimation.applyCameraDamping`) applied
 * to routine in-mode follow ticks only — never to a mode/cameraState
 * transition or the first-ever pose, both of which deliberately move to the
 * raw target in full (see `recompute`'s branches). At a ~1s GPS interval
 * (`driverBestNavigation`'s cadence) this reaches ~95% of the way to a fresh
 * target per tick (1 - e^-3 ≈ 0.95) — most of the raw movement/look-ahead
 * prediction still lands, but a single noisy fix is blended rather than
 * applied outright, on top of (not instead of) the existing movement/
 * rotation-threshold gating below. Tuned as a starting value; the Bible
 * specifies "no shaking," not an exact damping constant, so this should be
 * verified/adjusted on a real device (none available in this environment).
 */
const CAMERA_DAMPING_FACTOR = 3;

// ---------------------------------------------------------------------------
// Map handle — a minimal structural type for what this controller needs
// from a mounted `react-native-maps` `MapView` ref. Deliberately not typed
// against the `react-native-maps` package itself: the rest of this codebase
// already treats the ref as untyped/`any` (see Map.native.tsx's lazy
// `require('react-native-maps')`, for Expo Go compatibility) — this
// interface is a narrow, safer alternative to `any` without adding a hard
// dependency on that package's type declarations.
// ---------------------------------------------------------------------------

export interface CameraControllerMapHandle {
  animateCamera: (
    camera: { center: LatLng; heading: number; pitch: number; zoom: number },
    options: { duration: number }
  ) => void;
  setPadding?: (padding: EdgePadding) => void;
  /**
   * Native fit (react-native-maps `fitToCoordinates`). When a handle
   * provides it — only CustomerHome's booking map does — PREVIEW/MATCHING
   * use the exact native route fit (see PreviewFit.ts) instead of the
   * engine-computed pose. Other maps (Driver navigation) keep the existing
   * pose pipeline unchanged.
   */
  fitToCoordinates?: (points: LatLng[], options: { edgePadding: EdgePadding; animated: boolean }) => void;
  /** Whether the native map has fired `onMapReady`. Required alongside `fitToCoordinates`; a fit never runs before it. */
  isReady?: () => boolean;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let mapHandle: CameraControllerMapHandle | null = null;
let unsubscribeStore: (() => void) | null = null;
let viewportSize = { ...FALLBACK_VIEWPORT };
/** False until a real `onLayout` size arrives — the native preview fit never runs against FALLBACK_VIEWPORT. */
let viewportMeasured = false;
/** Inputs of the last native preview fit applied (see PreviewFit.shouldRefitPreview); null forces the next one. */
let lastPreviewFit: PreviewFitInput | null = null;

/** UI chrome AutoFitEngine reserves space for — see `setChrome`. Starts equivalent to the flat default every auto-fit used before chrome-awareness existed, so behaviour doesn't change until a real component reports actual sizes. */
let chrome: AutoFitChrome = { ...DEFAULT_CHROME, extraPadding: DEFAULT_EDGE_PADDING };

let lastAppliedPose: CameraAnimationState | null = null;
let lastAppliedMode: NavigationMode | null = null;
let lastAppliedCameraState: NavigationState['cameraState'] | null = null;
let lastSnapshot: RelevantSnapshot | null = null;

// ---------------------------------------------------------------------------
// Public API — the (future) NavigationMap component's integration surface
// ---------------------------------------------------------------------------

/**
 * Attaches the live MapView handle this controller should drive. Safe to
 * call every time the map (re)mounts. Immediately (re)applies the current
 * navigation state so the map frames correctly the moment it's ready,
 * rather than waiting for the next store change.
 */
export function attachMap(handle: CameraControllerMapHandle): () => void {
  // If a different map is still attached (a screen transition can attach the
  // incoming map before the outgoing one's cleanup runs), it is simply replaced.
  mapHandle = handle;
  if (!unsubscribeStore) {
    unsubscribeStore = useNavigationStore.subscribe(handleStoreChange);
  }
  lastSnapshot = null; // force the upcoming call to treat this as a change
  lastPreviewFit = null; // a (re)attached map has not been fitted yet
  handleStoreChange();

  // Returned detacher is bound to THIS handle: if another map has attached
  // since, calling it is a no-op, so a stale cleanup can't detach (and stop
  // driving) the newer screen's map.
  return () => detachMap(handle);
}

/**
 * Detaches the map handle, unsubscribes from the store and resets animation
 * bookkeeping. Call on unmount. Pass the handle given to `attachMap` (or use
 * the function it returns) to detach only if that map is still the attached
 * one; with no argument it detaches whatever is attached.
 */
export function detachMap(handle?: CameraControllerMapHandle): void {
  if (handle && mapHandle !== handle) return;
  mapHandle = null;
  lastAppliedPose = null;
  lastAppliedMode = null;
  lastAppliedCameraState = null;
  lastSnapshot = null;
  lastPreviewFit = null;
  if (unsubscribeStore) {
    unsubscribeStore();
    unsubscribeStore = null;
  }
}

/**
 * Reports the MapView's real rendered size (from its `onLayout`), so
 * auto-fit zoom calculations use the actual viewport instead of the
 * fallback constant. Ignored if given a non-positive size.
 */
export function setViewportSize(size: { width: number; height: number }): void {
  if (size.width > 0 && size.height > 0) {
    viewportSize = size;
    viewportMeasured = true;
    refitPreviewIfDue();
  }
}

/**
 * Updates the UI chrome AutoFitEngine reserves space for (safe area, bottom
 * sheet height, floating buttons, navigation banner height, map controls
 * width — see `AutoFitChrome`). Merges onto the existing chrome rather than
 * replacing it wholesale, so e.g. a bottom sheet resize doesn't require
 * re-supplying safe-area insets. Intended caller: a future
 * NavigationHUD/TripBottomCard/MapControls reporting its own measured size.
 */
export function setChrome(partial: Partial<AutoFitChrome>): void {
  chrome = { ...chrome, ...partial };
  refitPreviewIfDue();
}

/**
 * Asks for the Customer booking route fit now — on `onMapReady`, or as an
 * explicit "show the whole route" action (`force: true` refits even when
 * nothing changed since the last fit, e.g. after the user panned away).
 * Only acts on a map that supports the native preview fit, in
 * PREVIEW/MATCHING; a no-op everywhere else.
 */
export function requestPreviewFit(options: { force?: boolean } = {}): void {
  if (options.force) lastPreviewFit = null;
  refitPreviewIfDue();
}

/** Re-evaluates the native preview fit after a viewport/chrome/readiness change. Never touches the Driver pose pipeline. */
function refitPreviewIfDue(): void {
  if (!mapHandle) return;
  const state = useNavigationStore.getState();
  if (!usesNativePreviewFit(state)) return;
  applyNativePreviewFit(state);
}

/** The camera pose this controller last actually applied, or null before the first one. For diagnostics/debug overlays only — nothing in the engine reads this to make decisions. */
export function getCurrentPose(): CameraAnimationState | null {
  return lastAppliedPose;
}

/** Street-level zoom for a manual "center on this point" request — matches the app's existing "premium street-level zoom" convention (the same visual tier as `dynamicZoomForSpeed`'s "city driving" value) rather than a fit-derived one, since there's no route/bounds to fit here. */
const RECENTER_ON_LOCATION_ZOOM = 17.5;

/**
 * Applies one "center on this point" camera move to an explicitly-given map
 * handle that is NOT this controller's tracked singleton, and never should
 * be — for a self-contained, non-trip map surface that will never be
 * `attachMap()`-registered (e.g. `MapPickerModal`'s own short-lived
 * coordinate-picker `MapView` — see that file's `handleGoToMyLocation`).
 * Per AGENTS.md's Camera Rules, no screen may call
 * `animateCamera()`/`animateToRegion()` itself; this is that request's
 * engine-owned equivalent for a map the singleton pipeline (`recompute`/
 * `applyPose`/`recenterOnLocation`, all below) doesn't and shouldn't track
 * — attaching a transient modal's map as the singleton would risk stealing
 * camera ownership from whatever trip/booking screen is mounted underneath
 * it, and detaching on close would leave that screen's camera un-driven
 * until its next focus change (see CustomerHome's own
 * `attachMap`/`useFocusEffect` wiring for what that singleton is actually
 * for). Deliberately has no store bookkeeping to update, unlike `applyPose`
 * — this map's pose isn't what `NavigationCompass` or any other store
 * consumer should ever reflect.
 */
export function animateCameraTo(handle: CameraControllerMapHandle, point: LatLng, zoom: number = RECENTER_ON_LOCATION_ZOOM): void {
  handle.animateCamera(
    { center: point, heading: 0, pitch: 0, zoom },
    { duration: RECENTER_DURATION }
  );
}

/**
 * One-shot "center the camera on this point" request for this controller's
 * own tracked singleton map — for screens whose attached map has no
 * mode-driven camera opinion right now (Bible/AGENTS.md: `IDLE`/`OFFLINE`
 * are deliberately "no camera opinion" in `CAMERA_PROFILES` above, e.g. a
 * Customer's home map before any trip exists) but still need a "go to my
 * location" affordance. Applied through the same `mapHandle`/`applyPose`
 * `recompute()` drives (see that function's doc), just outside the
 * mode/cameraState-driven pipeline, since a manual recenter tap isn't a
 * trip-lifecycle event and doesn't fit `NavigationMode`/`CameraState`'s
 * vocabulary. No-ops if no map is currently attached.
 */
export function recenterOnLocation(point: LatLng, zoom: number = RECENTER_ON_LOCATION_ZOOM): void {
  if (!mapHandle) return;

  const pose: CameraAnimationState = {
    center: point,
    bearing: 0,
    pitch: 0,
    zoom,
    padding: DEFAULT_EDGE_PADDING,
    timestampMs: Date.now(),
  };

  const { mode, cameraState } = useNavigationStore.getState();
  applyPose(pose, RECENTER_DURATION, mode, cameraState);
}

/**
 * Applies an exact, caller-supplied camera pose (center + bearing + pitch +
 * zoom) to this controller's own tracked singleton map — the mode-independent
 * counterpart to `recenterOnLocation` for a screen that needs a full pose
 * move (heading-up rotation, a specific pitch/zoom) rather than a flat/north
 * "center on this point." Intended for a screen whose attached map has no
 * mode-driven camera opinion (per `CAMERA_PROFILES`'s `IDLE`/`OFFLINE` rows)
 * but still owns its own turn-by-turn-style camera behavior outside the trip
 * lifecycle — e.g. `app/(tabs)/navigate.tsx`'s standalone point-to-point
 * navigation, which deliberately never calls a `NavigationActions` mode
 * transition (it isn't a ride, and this device's `NavigationStore.mode` may
 * simultaneously belong to a real trip elsewhere in the same app — driving
 * this screen's camera through mode transitions would risk corrupting that
 * trip's camera state). Applied through the same `mapHandle`/`applyPose`
 * path every mode-driven camera update uses — this remains the one and only
 * place `animateCamera` is ever called from, not a second camera pipeline.
 * No-ops if no map is currently attached.
 */
export function applyManualPose(
  pose: { center: LatLng; bearing: number; pitch: number; zoom: number },
  durationMs: number = RECENTER_DURATION
): void {
  if (!mapHandle) return;

  const { mode, cameraState } = useNavigationStore.getState();
  applyPose({ ...pose, padding: DEFAULT_EDGE_PADDING, timestampMs: Date.now() }, durationMs, mode, cameraState);
}

/**
 * One-shot "fit these points in view" request for this controller's own
 * tracked singleton map — the mode-independent counterpart to
 * `AutoFitEngine.fitPreview`/`fitCompleted` (which only ever run inside the
 * mode-driven `recompute()` pipeline below) for the same kind of screen
 * `applyManualPose` above serves. Reuses `AutoFitEngine.fitPoints` directly
 * rather than any new bounds/zoom math — same north-up, flat framing every
 * other fit shot in this engine produces. No-ops if no map is attached, or
 * if `fitPoints` reports fewer than 2 valid points to fit (see its own doc).
 */
export function fitPointsNow(points: (LatLng | null | undefined)[], durationMs: number = ARRIVAL_DURATION): void {
  if (!mapHandle) return;

  const pose = fitPoints(points, viewportSize, chrome);
  if (!pose) return;

  const { mode, cameraState } = useNavigationStore.getState();
  applyPose(pose, durationMs, mode, cameraState);
}

// ---------------------------------------------------------------------------
// Store subscription
// ---------------------------------------------------------------------------

interface RelevantSnapshot {
  mode: NavigationMode;
  cameraState: NavigationState['cameraState'];
  driverLocation: LatLng | null;
  pickup: LatLng | null;
  destination: LatLng | null;
  heading: number | null;
  course: number | null;
  speed: number | null;
  /** Route identity — a route that arrives (or is replaced) after the mode change must still reach the fit. Follow poses don't read the route, so for them a route-only change computes the same target and the gating applies nothing. */
  routeId: string | null;
}

function toSnapshot(state: NavigationState): RelevantSnapshot {
  return {
    mode: state.mode,
    cameraState: state.cameraState,
    driverLocation: state.driverLocation,
    pickup: state.pickup,
    destination: state.destination,
    heading: state.heading,
    course: state.course,
    speed: state.speed,
    routeId: state.route?.id ?? null,
  };
}

function latLngEqual(a: LatLng | null, b: LatLng | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.latitude === b.latitude && a.longitude === b.longitude;
}

function snapshotsEqual(a: RelevantSnapshot | null, b: RelevantSnapshot | null): boolean {
  if (a === null || b === null) return false;
  return (
    a.mode === b.mode &&
    a.cameraState === b.cameraState &&
    latLngEqual(a.driverLocation, b.driverLocation) &&
    latLngEqual(a.pickup, b.pickup) &&
    latLngEqual(a.destination, b.destination) &&
    a.heading === b.heading &&
    a.course === b.course &&
    a.speed === b.speed &&
    a.routeId === b.routeId
  );
}

/**
 * Phase 6A (Camera Runtime Activation) verification-only logging — prints
 * every NavigationStore update CameraController receives while a map is
 * attached. Extended in Phase 6.5 (Camera Runtime Verification, Task 7) to
 * add `heading`/`speed`/`cameraState` and a `timestampMs` — that phase's own
 * checklist ("Confirm every runtime update logs: Mode, GPS, Heading, Speed,
 * Route, ETA, Camera state") named three fields the Phase 6A version didn't
 * carry yet; `timestampMs` lets a reader measure real GPS-update/recompute
 * cadence from the log instead of guessing from wall-clock console
 * timestamps. Fires before the snapshot-equality gate below, so it logs
 * every store change, not just ones that end up moving the camera — this is
 * what makes it useful for confirming "no update is dropped" separately
 * from "did the camera actually move." `__DEV__`-gated, matching the
 * precedent set by `NavigationProvider`'s `logTransitionsInDev()` (Phase
 * 5.5B) — instrumentation only, no behaviour change.
 *
 * Phase 7: throttled to at most once per 500ms — GPS ticks as fast as
 * 1/sec (driverBestNavigation) made this a steady Metro console spam
 * source with no verification value beyond the first line in any given
 * window; still well under GPS's own cadence, so no update pattern is lost.
 */
const RUNTIME_LOG_THROTTLE_MS = 500;
let lastRuntimeLogAtMs = 0;

function logRuntimeUpdateInDev(state: NavigationState): void {
  if (!__DEV__) return;
  const now = Date.now();
  if (now - lastRuntimeLogAtMs < RUNTIME_LOG_THROTTLE_MS) return;
  lastRuntimeLogAtMs = now;
  console.log('[CameraController] runtime update', {
    timestampMs: Date.now(),
    mode: state.mode,
    cameraState: state.cameraState,
    gps: state.gpsState.status,
    heading: state.heading,
    speed: state.speed,
    route: state.route ? { id: state.route.id, etaSeconds: state.etaSeconds } : null,
    etaSeconds: state.etaSeconds,
    driverPosition: state.driverLocation,
  });
}

function handleStoreChange(): void {
  if (!mapHandle) return;
  const state = useNavigationStore.getState();
  logRuntimeUpdateInDev(state);
  const snapshot = toSnapshot(state);
  if (snapshotsEqual(snapshot, lastSnapshot)) return;
  lastSnapshot = snapshot;
  recompute(state);
}

// ---------------------------------------------------------------------------
// Target pose resolution
// ---------------------------------------------------------------------------

/**
 * Where the camera should look for a follow/arrival mode — driving modes
 * project the raw fix forward (Bible: "Camera follows NOT the current GPS.
 * Instead predict future movement... This removes shaking"); arrival modes
 * focus a fixed point instead (the pickup/destination pin, not the vehicle).
 */
/**
 * The direction the follow camera steers by. On the Driver's own device that
 * is the filtered `course` (CourseFilter.ts) — the same value the navigation
 * arrow is aligned to. A Customer device keeps the realtime `heading` it
 * receives for the driver (unchanged behaviour). Null means "no trusted
 * direction yet" — never silently north.
 */
function followDirection(state: NavigationState): number | null {
  return state.actor === 'driver' ? state.course : state.heading;
}

function resolveFollowCenter(mode: NavigationMode, state: NavigationState): LatLng | null {
  switch (mode) {
    case NavigationMode.DRIVER_TO_PICKUP:
    case NavigationMode.TRIP_IN_PROGRESS: {
      if (!state.driverLocation) return null;
      const direction = followDirection(state);
      // No trusted direction: frame the driver without projecting ahead.
      if (direction === null) return state.driverLocation;
      const lookAhead = calculateLookAheadDistance(state.speed ?? 0);
      return calculateLookAheadPoint(state.driverLocation, direction, lookAhead).point;
    }
    case NavigationMode.ARRIVED_PICKUP:
      return state.pickup;
    case NavigationMode.ARRIVED_DROPOFF:
      return state.destination;
    default:
      return state.driverLocation ?? state.pickup ?? state.destination ?? null;
  }
}

function followOrArrivalPose(mode: NavigationMode, state: NavigationState): CameraAnimationState | null {
  const profile = CAMERA_PROFILES[mode];
  const center = resolveFollowCenter(mode, state);
  if (!center) return null;

  const speed = state.speed ?? 0;
  // Without a trusted direction, keep whatever bearing the camera already has
  // instead of snapping north.
  const direction = followDirection(state);
  const bearing =
    profile.bearingSource === 'heading'
      ? normalizeHeading(direction ?? lastAppliedPose?.bearing ?? 0)
      : 0;
  const pitch = dynamicPitchForMode(profile, speed);
  const zoom = profile.zoom === 'dynamic' ? dynamicZoomForSpeed(speed) : profile.zoom;

  const basePadding = mergeChromeIntoPadding(chrome);
  let padding = basePadding;

  if (profile.followAnchorRatio !== 0.5 && viewportSize.height > 0) {
    const requiredTop = basePadding.bottom + viewportSize.height * (2 * profile.followAnchorRatio - 1);
    padding = {
      ...basePadding,
      top: Math.max(basePadding.top, requiredTop),
    };
  }

  return {
    center,
    bearing,
    pitch,
    zoom,
    padding,
    timestampMs: Date.now(),
  };
}

/**
 * The single function that turns full navigation state into one target
 * camera pose (or null, meaning "no camera opinion right now").
 *
 * Precedence: PREVIEW/MATCHING/TRIP_COMPLETED are unconditional per the
 * Bible's table (mode alone decides — nothing currently keeps `cameraState`
 * in sync with mode transitions, so a stale `cameraState` must never
 * override these three). IDLE/OFFLINE have no camera opinion. For the
 * remaining "actively driving/arriving" modes, `cameraState` layers in as a
 * genuine user-facing override: FREE_EXPLORE pauses everything (the user is
 * mid-gesture), FIT_ROUTE/OVERVIEW let a screen request either fit view at
 * any point during the drive (Bible's closing "Camera State Manager"
 * section) — anything else falls through to that mode's own follow/arrival
 * behaviour.
 */
function computeTargetPose(state: NavigationState): CameraAnimationState | null {
  if (state.mode === NavigationMode.PREVIEW || state.mode === NavigationMode.MATCHING) {
    return fitPreview(state.pickup, state.destination, state.route, viewportSize, chrome);
  }
  if (state.mode === NavigationMode.TRIP_COMPLETED) {
    return fitCompleted(state.driverLocation, state.destination, viewportSize, chrome);
  }
  if (state.mode === NavigationMode.IDLE || state.mode === NavigationMode.OFFLINE) {
    return null;
  }

  if (state.cameraState === 'FREE_EXPLORE') return null;
  if (state.cameraState === 'FIT_ROUTE') {
    return fitPreview(state.pickup, state.destination, state.route, viewportSize, chrome);
  }
  if (state.cameraState === 'OVERVIEW') {
    return fitCompleted(state.driverLocation, state.destination, viewportSize, chrome);
  }

  return followOrArrivalPose(state.mode, state);
}

// ---------------------------------------------------------------------------
// Gating + apply
// ---------------------------------------------------------------------------

/**
 * Blends `from` toward `target` using `CameraAnimation.applyCameraDamping`
 * (position + zoom + pitch as plain per-axis damping, bearing via
 * `interpolateBearing` so it still takes the shortest arc) — the "predict ->
 * camera -> animation" pipeline's smoothing stage, layered on top of (not
 * instead of) the movement/rotation-threshold gating that already decides
 * *whether* to react at all. `applyCameraDamping(0, 1, factor, dt)` derives
 * a single 0-1 blend weight for this tick (frame-time independent), reused
 * for every axis rather than re-deriving the exponential formula per field.
 */
function dampPose(from: CameraAnimationState, target: CameraAnimationState, dampingFactor: number, deltaSeconds: number): CameraAnimationState {
  const t = applyCameraDamping(0, 1, dampingFactor, deltaSeconds);
  return {
    center: {
      latitude: lerp(from.center.latitude, target.center.latitude, t),
      longitude: lerp(from.center.longitude, target.center.longitude, t),
    },
    bearing: interpolateBearing(from.bearing, target.bearing, t),
    zoom: lerp(from.zoom, target.zoom, t),
    pitch: lerp(from.pitch, target.pitch, t),
    padding: target.padding,
    timestampMs: Date.now(),
  };
}

/**
 * Applies one pose to the currently-attached singleton map and records it —
 * the one place `recompute()`'s reactive pipeline and `recenterOnLocation()`'s
 * direct one-shot request both end up, so neither can independently decide
 * what "the camera just moved" means (Phase 9D camera runtime cleanup: these
 * were previously two separate call sites, and only `recompute()`'s
 * published `bearing`/`zoom`/`pitch` back into the store or updated
 * `lastAppliedMode`/`lastAppliedCameraState` — `recenterOnLocation()`'s own
 * copy silently skipped both, so `NavigationCompass`'s needle and the
 * transition-vs-routine-tick bookkeeping could go stale after a manual
 * recenter). Not used by `animateCameraTo()`, which deliberately operates on
 * an explicitly-given, non-singleton handle (see its own doc) that has no
 * store bookkeeping to update.
 */
function applyPose(rawPose: CameraAnimationState, durationMs: number, mode: NavigationMode, cameraState: NavigationState['cameraState']): void {
  if (!mapHandle) return;

  // 2D top-down only: every camera pose is flattened here, the one place the
  // engine moves the map, so no mode can tilt it into a 3D view.
  const pose: CameraAnimationState = { ...rawPose, pitch: MIN_PITCH };

  // Native map engines do not support animating `mapPadding` via the `animateCamera`
  // object. Instead, we must apply the padding directly to the MapView prop, which
  // instantly shifts the viewport center that the camera animation then pivots around.
  // For auto-fit poses, the padding has also been fully baked into `pose.zoom`.
  if (mapHandle.setPadding) {
    mapHandle.setPadding(pose.padding);
  }

  mapHandle.animateCamera(
    { center: pose.center, heading: pose.bearing, pitch: pose.pitch, zoom: pose.zoom },
    { duration: durationMs }
  );

  // Publishes what the camera is now doing back into the store —
  // NavigationState.bearing/zoom/pitch existed but nothing wrote them before
  // Phase 7, so NavigationCompass's needle (reads `bearing`) was permanently
  // frozen at 0°. Read-only from every other consumer's perspective: this is
  // the one place camera pose becomes store data.
  useNavigationStore.setState({ bearing: pose.bearing, zoom: pose.zoom, pitch: pose.pitch });

  lastAppliedPose = pose;
  lastAppliedMode = mode;
  lastAppliedCameraState = cameraState;
}

/** PREVIEW/MATCHING on a map that offers the native fit (CustomerHome's booking map only). */
function usesNativePreviewFit(state: NavigationState): boolean {
  return (
    !!mapHandle?.fitToCoordinates &&
    (state.mode === NavigationMode.PREVIEW || state.mode === NavigationMode.MATCHING)
  );
}

/**
 * The Customer booking route fit: pickup + drop-off + every route vertex,
 * fitted natively into the map area above the measured booking card (see
 * PreviewFit.ts). Applied in full (never damped), and only when its inputs
 * genuinely changed, so the user's own panning/zooming is kept until the
 * route, an endpoint, the viewport or the card size changes, or a refit is
 * requested.
 */
function applyNativePreviewFit(state: NavigationState): void {
  const handle = mapHandle;
  if (!handle?.fitToCoordinates) return;

  const ready = isPreviewFitReady({
    viewportMeasured,
    mapReady: handle.isReady?.() ?? false,
    needsBookingCard: state.mode === NavigationMode.PREVIEW,
    bottomSheetHeight: chrome.bottomSheetHeight,
  });
  if (!ready) return;

  const padding = previewEdgePadding(chrome.safeArea, chrome.bottomSheetHeight, viewportSize);
  const input: PreviewFitInput = {
    mode: state.mode,
    routeId: state.route?.id ?? null,
    pickup: state.pickup,
    destination: state.destination,
    viewport: { ...viewportSize },
    padding,
  };
  if (!shouldRefitPreview(lastPreviewFit, input)) return;

  const corners = previewFitCorners(previewFitPoints(state.pickup, state.destination, state.route?.path));
  if (!corners) return;

  handle.fitToCoordinates(corners, { edgePadding: padding, animated: true });
  lastPreviewFit = input;
  // The provider picks the exact centre/zoom. Record the engine's estimate
  // of the same framing so the bookkeeping (next mode's eased transition,
  // the store's bearing/zoom/pitch) stays as it was with the pose pipeline.
  const estimate = fitPreview(state.pickup, state.destination, state.route, viewportSize, chrome);
  if (estimate) {
    lastAppliedPose = { ...estimate, pitch: MIN_PITCH };
    useNavigationStore.setState({ bearing: estimate.bearing, zoom: estimate.zoom, pitch: MIN_PITCH });
  }
  lastAppliedMode = state.mode;
  lastAppliedCameraState = state.cameraState;
}

function recompute(state: NavigationState): void {
  if (!mapHandle) return;

  if (usesNativePreviewFit(state)) {
    applyNativePreviewFit(state);
    return;
  }

  const target = computeTargetPose(state);
  if (!target) return;

  const isFirstApplication = lastAppliedPose === null;
  const transitioned = lastAppliedMode !== state.mode || lastAppliedCameraState !== state.cameraState;
  // A recenter is a specific transition sub-case (mode unchanged, camera
  // intent returning from FREE_EXPLORE to FOLLOW_DRIVER — see
  // NavigationStore.recenter()) that the Bible calls out as its own named
  // behaviour ("the camera smoothly returns to FOLLOW_DRIVER"), distinct
  // from a full mode change — it should feel snappier than e.g. entering
  // DRIVER_TO_PICKUP fresh, not identical to it.
  const isRecenter =
    transitioned && lastAppliedMode === state.mode && lastAppliedCameraState === 'FREE_EXPLORE' && state.cameraState === 'FOLLOW_DRIVER';

  let appliedPose: CameraAnimationState;
  let shouldApply: boolean;
  let durationMs: number;

  if (isFirstApplication) {
    // No prior pose to animate from — snap directly to the target rather
    // than tweening from an arbitrary/undefined starting camera.
    appliedPose = target;
    shouldApply = true;
    durationMs = 0;
  } else if (transitioned) {
    // Entering a new mode or camera intent deserves a deliberate, eased
    // transition (Bible/Architecture.md: DRIVER_TO_PICKUP's camera "eases
    // in smoothly on entry rather than jumping") — not the snappier
    // routine-follow duration used for in-mode GPS ticks below, and moving
    // to the raw target rather than a damped blend of the old mode's stale
    // pose (damping is for steady-state follow noise, not a deliberate
    // intent change).
    appliedPose = target;
    shouldApply = true;
    durationMs = isRecenter ? RECENTER_DURATION : ARRIVAL_DURATION;
  } else {
    const from = lastAppliedPose as CameraAnimationState;
    const distanceMovedMeters = distanceMeters(from.center, target.center);
    const headingDelta = Math.abs(shortestBearing(from.bearing, target.bearing) - from.bearing);
    const zoomDelta = Math.abs(target.zoom - from.zoom);

    const movementThreshold = calculateMovementThreshold(from.zoom);
    const rotationThreshold = calculateRotationThreshold(state.speed ?? 0);

    shouldApply =
      shouldAnimate(distanceMovedMeters, movementThreshold) ||
      shouldRotate(headingDelta, rotationThreshold) ||
      zoomDelta > ZOOM_CHANGE_EPSILON;
    durationMs = calculateAnimationDuration(distanceMovedMeters, state.speed ?? undefined);

    // Gating above still runs against the raw target (unchanged) — only the
    // pose actually sent to the map is damped, so a single noisy fix that
    // does clear the threshold arrives smoothed rather than as a full jump.
    const deltaSeconds = Math.max(0, (target.timestampMs - from.timestampMs) / 1000);
    appliedPose = dampPose(from, target, CAMERA_DAMPING_FACTOR, deltaSeconds);
  }

  if (!shouldApply) return;

  applyPose(appliedPose, durationMs, state.mode, state.cameraState);
}

// TODO(NavigationMap): call `attachMap(mapRef.current)` from `onMapReady`,
// `setViewportSize({ width, height })` from `onLayout`, and `detachMap()` on
// unmount. Once GPSManager is wired into NavigationStore (Architecture.md
// Rollout plan step 4), `driverLocation`/`heading`/`speed` updates will flow
// into this controller automatically via the store subscription above — no
// change to this file will be needed for that wiring to take effect.
