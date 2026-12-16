import { useNow } from '@/hooks/useNow';
import { usePollWhileActive } from '@/hooks/usePollWhileActive';
import { useShallow } from 'zustand/react/shallow';
import type { MapVehicle, VehicleMarkerVariant } from '@/components/map';
import { Map, ProvinceLabel } from '@/components/map';
import { getNearbyHexes } from '@/core/spatialEngine';

import { BackButton, IconButton } from '@/components/ui';
import { colors } from '@/constants/theme';
import { useSnappedLocation } from '@/hooks/useSnappedLocation';
import { calculateDistanceMeters } from '@/lib/distance';
import {
  attachMap,
  recenterOnLocation,
  requestPreviewFit,
  setChrome,
  setViewportSize,
} from '@/navigation/NavigationEngine/CameraController';
import * as GPSManager from '@/navigation/NavigationEngine/GPSManager';
import { useNavigation } from '@/navigation/NavigationEngine/hooks/useNavigation';
import { useNavigationMode } from '@/navigation/NavigationEngine/NavigationHooks';
import { NavigationMode } from '@/navigation/NavigationEngine/NavigationModes';
import { useNavigationStore } from '@/navigation/NavigationEngine/NavigationStore';
import { safeTransition } from '@/navigation/NavigationEngine/safeTransition';
import { findNearbyDrivers } from '@/features/customer/services/discoveryEngine';
import { useRideStore, useSettingsStore } from '@/state';
import { retryDeliveryRecovery, useDeliveryStore } from '@/state/deliveryStore';
import { useBookingRecovery } from './useBookingRecovery';
import type { Location as GeoLocation } from '@/types';
import type { CancellationReason } from '@/features/customer/types';
import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect, useNavigation as useRootNavigation } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import {
  Easing,
  cancelAnimation,
  runOnJS,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BookingRecoveryCard, DeliveryPlannerSheet, MatchingOverlay, RidePlannerSheet } from './booking';
import { useBookingCardHeight } from './booking/useBookingCardLayout';
import { ActiveTripCard, CancellationModal } from './trip';

// Simulated nearby Driver vehicles shown idling around the customer
// while there's no live driver location to display yet.
const NEARBY_VEHICLE_MIN_COUNT = 2;
const NEARBY_VEHICLE_MAX_COUNT = 4;
// Must stay inside the map's default "premium street-level zoom" viewport
// (latitudeDelta 0.0035 / longitudeDelta 0.0016, used in getInitialRegion and
// handleRecenter) — that view only spans ~195m half-height / ~87m half-width
// from center. A larger radius scatters vehicles past the visible camera
// edge, where they still render but are indistinguishable from not showing.
const NEARBY_VEHICLE_RADIUS_METERS = 80;
const VEHICLE_IDLE_JITTER_DEGREES = 0.00002;
const METERS_PER_DEGREE_LAT = 111320;

// How close the pickup pin needs to be to the live GPS dot to count as "the
// same spot" — the pickup (raw GPS) and userLocation (road-snapped GPS) come
// from independent fixes, so a tiny tolerance absorbs snapping drift instead
// of requiring bit-exact coordinates.
const PICKUP_LIVE_LOCATION_MATCH_METERS = 25;

function generateNearbyVehicles(center: GeoLocation): MapVehicle[] {
  const count =
    NEARBY_VEHICLE_MIN_COUNT +
    Math.floor(Math.random() * (NEARBY_VEHICLE_MAX_COUNT - NEARBY_VEHICLE_MIN_COUNT + 1));

  return Array.from({ length: count }, (_, index) => {
    // Uniform random point within the radius circle.
    const r = NEARBY_VEHICLE_RADIUS_METERS * Math.sqrt(Math.random());
    const theta = Math.random() * 2 * Math.PI;
    const metersPerDegreeLng = METERS_PER_DEGREE_LAT * Math.cos((center.latitude * Math.PI) / 180);

    return {
      id: `nearby-vehicle-${index}-${Date.now()}`,
      latitude: center.latitude + (r * Math.cos(theta)) / METERS_PER_DEGREE_LAT,
      longitude: center.longitude + (r * Math.sin(theta)) / metersPerDegreeLng,
      heading: Math.floor(Math.random() * 360),
      variant: 'economy' as VehicleMarkerVariant,
    };
  });
}

interface VehicleIdleJitterProps {
  id: string;
  baseLat: number;
  baseLng: number;
  onJitter: (id: string, latitude: number, longitude: number) => void;
}

/**
 * Non-visual driver that nudges a nearby vehicle's coordinate by a tiny
 * random amount every ~3-4s so it feels alive. AnimatedVehicleMarker already
 * smoothly interpolates any coordinate change it's given, so this only needs
 * to hand it a new (barely different) target position on each cycle.
 */
function VehicleIdleJitter({ id, baseLat, baseLng, onJitter }: VehicleIdleJitterProps) {
  const pulse = useSharedValue(0);

  const triggerJitter = useCallback(() => {
    const jitterLat = (Math.random() * 2 - 1) * VEHICLE_IDLE_JITTER_DEGREES;
    const jitterLng = (Math.random() * 2 - 1) * VEHICLE_IDLE_JITTER_DEGREES;
    onJitter(id, baseLat + jitterLat, baseLng + jitterLng);
  }, [id, baseLat, baseLng, onJitter]);

  useEffect(() => {
    const halfCycleMs = 1500 + Math.random() * 500; // full cycle ~3-4s

    pulse.value = withRepeat(
      withSequence(
        withTiming(1, { duration: halfCycleMs, easing: Easing.inOut(Easing.ease) }),
        withTiming(0, { duration: halfCycleMs, easing: Easing.inOut(Easing.ease) }, (finished) => {
          if (finished) {
            runOnJS(triggerJitter)();
          }
        })
      ),
      -1,
      false
    );

    return () => {
      cancelAnimation(pulse);
    };
  }, [pulse, triggerJitter]);

  return null;
}

/**
 * Customer Home Screen
 * Full-screen map with ride planning card
 * Shows matching overlay and active trip card based on ride status
 */
export function CustomerHome() {
  const insets = useSafeAreaInsets();
  const {
    status,
    mode,
    activeTrip,
    pickup,
    destination,
    isPickupManual,
    routeCoordinates,
    routeDurationMinutes,
    customerHex9,
    requestRide,
    cancelRide,
    completeRide,
    setStatus,
    checkServiceAreaAvailable,
    fetchVehicleOptions,
    dispatchNotice,
    clearDispatchNotice,
  } = useRideStore(
    useShallow((s) => ({ status: s.status, mode: s.mode, activeTrip: s.activeTrip, pickup: s.pickup, destination: s.destination, isPickupManual: s.isPickupManual, routeCoordinates: s.routeCoordinates, routeDurationMinutes: s.routeDurationMinutes, customerHex9: s.customerHex9, requestRide: s.requestRide, cancelRide: s.cancelRide, completeRide: s.completeRide, setStatus: s.setStatus, checkServiceAreaAvailable: s.checkServiceAreaAvailable, fetchVehicleOptions: s.fetchVehicleOptions, dispatchNotice: s.dispatchNotice, clearDispatchNotice: s.clearDispatchNotice })),
  );

  const { h3DebugMode, toggleH3DebugMode } = useSettingsStore(
    useShallow((s) => ({ h3DebugMode: s.h3DebugMode, toggleH3DebugMode: s.toggleH3DebugMode })),
  );
  const { location: userLocation, province, loading: locationLoading } = useSnappedLocation();

  // Navigation Engine — drives PREVIEW/MATCHING mode alongside this screen's
  // own booking status. See the status-sync effect below for MATCHING, and
  // RidePlannerSheet for PREVIEW (pickup/destination selection).
  const navigation = useNavigation();
  const navigationMode = useNavigationMode();

  // Vehicle classes/rates are admin-configured catalog data, not per-ride
  // state. Loads once here and again on every foreground resume, but
  // fetchVehicleOptions() itself caches the result for VEHICLE_CLASSES_CACHE_MS
  // (rideStore.ts) -- a resume within that window never calls the network.
  usePollWhileActive(fetchVehicleOptions, null);

  // Hides the bottom tab bar while the "Send a package" screen is active
  // (rideStore mode === 'delivery') — this is the Home tab's own route, so
  // setOptions on it directly controls the shared Tabs navigator's tab bar
  // while Home is focused. Resets to the default (tabBarStyle from the
  // Tabs layout's screenOptions) on mode change and on unmount, so normal
  // bottom navigation is restored as soon as the screen is left.
  const rootNavigation = useRootNavigation();
  useEffect(() => {
    // setOptions's generic type doesn't know about bottom-tabs' tabBarStyle
    // option (that type only exists on the bottom-tabs navigator's own typed
    // hook) -- cast narrowly here rather than pulling in that extra type.
    (rootNavigation.setOptions as (options: Record<string, unknown>) => void)({
      tabBarStyle: mode === 'delivery' ? { display: 'none' } : undefined,
    });
    return () => {
      (rootNavigation.setOptions as (options: Record<string, unknown>) => void)({ tabBarStyle: undefined });
    };
  }, [mode, rootNavigation]);

  // Checkpoint 1 (informational only): checked once, the first time the
  // customer's own GPS location is acquired after this screen mounts. Does
  // not gate booking at all -- that's Checkpoint 2, on rideStore's
  // pickupServiceAreaAvailable, which tracks whatever pickup will actually
  // be used for the order (own GPS, manual search, or a map pin), not the
  // device's location. This lets a customer standing outside coverage still
  // book a ride for a pickup elsewhere within coverage.
  const [showServiceAreaBanner, setShowServiceAreaBanner] = useState(false);
  const hasCheckedHomeLocationRef = useRef(false);

  const [showCancellationModal, setShowCancellationModal] = useState(false);
  // Active-trip only: ActiveTripCard (trip tracking, outside the booking
  // fix) keeps its existing slide/fade while the map is dragged. Booking
  // cards and the floating buttons never read this — they stay fixed.
  const [isActiveTripMapDragging, setIsActiveTripMapDragging] = useState(false);
  const [mapType, setMapType] = useState<'standard' | 'terrain' | 'hybrid'>('standard');
  const [showH3Grid, setShowH3Grid] = useState(false);
  const [matchingPhase, setMatchingPhase] = useState<'searching' | 'expanded'>('searching');
  const mapRef = useRef<any>(null);

  // The map's own onMapReady — CameraController never fits before it.
  const isMapReadyRef = useRef(false);
  const handleMapReady = useCallback(() => {
    isMapReadyRef.current = true;
    requestPreviewFit();
  }, []);

  // Attaches this screen's own map ref to CameraController — the same
  // attachMap/detachMap wiring <NavigationMap/> does internally, reused
  // directly here since this screen keeps its own raw <Map> (h3 grid,
  // simulated nearby vehicles, live-location dot, arrival badge — none of
  // which <NavigationMap/> exposes). CameraController only ever drives one
  // map at a time (module-level singleton), and this screen can stay
  // mounted underneath /(customer)/trip in the stack — useFocusEffect keeps
  // ownership tied to whichever screen the user is actually looking at,
  // instead of a plain mount-once effect that would leave this map
  // detached after a back-navigation round trip.
  useFocusEffect(
    useCallback(() => {
      const detach = attachMap({
        // `options.duration` unwrapped here — see NavigationMap.tsx's
        // identical adapter for why: `Map`'s exposed `animateCamera` takes
        // a bare `duration?: number`, not CameraController's `{ duration }`
        // options object (Phase 9D camera runtime cleanup).
        animateCamera: (camera, options) => {
          mapRef.current?.animateCamera?.(camera, options.duration);
        },
        // Booking route fit (PREVIEW/MATCHING): CameraController calls the
        // map's native fitToCoordinates with padding for the area above the
        // booking card — see PreviewFit.ts. Still CameraController's call,
        // never this screen's.
        fitToCoordinates: (points, options) => {
          mapRef.current?.fitToCoordinates?.(points, options);
        },
        isReady: () => isMapReadyRef.current,
      });
      return detach;
    }, [])
  );

  useEffect(() => {
    setChrome({ safeArea: insets });
  }, [insets.top, insets.right, insets.bottom, insets.left]);

  const handleMapLayout = useCallback((event: { nativeEvent: { layout: { width: number; height: number } } }) => {
    const { width, height } = event.nativeEvent.layout;
    setViewportSize({ width, height });
  }, []);

  // Debug-only feature: force the grid off if h3DebugMode is turned off while
  // it's showing, so customers can never be left staring at hexagons with no
  // toggle button left to dismiss them.
  useEffect(() => {
    if (!h3DebugMode && showH3Grid) {
      setShowH3Grid(false);
    }
  }, [h3DebugMode, showH3Grid]);

  // Simulated nearby Driver vehicles, spawned once around the customer's
  // first known location so they don't jump around as GPS fixes update.
  const [baseNearbyVehicles, setBaseNearbyVehicles] = useState<MapVehicle[]>([]);
  const [nearbyVehicles, setNearbyVehicles] = useState<MapVehicle[]>([]);

  useEffect(() => {
    if (userLocation && baseNearbyVehicles.length === 0) {
      const generated = generateNearbyVehicles(userLocation);
      setBaseNearbyVehicles(generated);
      setNearbyVehicles(generated);
    }
  }, [userLocation, baseNearbyVehicles.length]);

  // Checkpoint 1: fires once, the first time GPS is acquired after mount --
  // not on every subsequent watcher update. Informational only; never
  // blocks the screen or booking (see the ref above).
  useEffect(() => {
    if (!userLocation || hasCheckedHomeLocationRef.current) return;
    hasCheckedHomeLocationRef.current = true;

    let isActive = true;

    checkServiceAreaAvailable(userLocation.latitude, userLocation.longitude)
      .then((available) => {
        if (isActive) {
          setShowServiceAreaBanner(!available);
        }
      })
      .catch((error) => {
        console.error('Failed to check service area availability:', error);
        if (isActive) {
          setShowServiceAreaBanner(false);
        }
      });

    return () => {
      isActive = false;
    };
  }, [userLocation, checkServiceAreaAvailable]);

  const handleVehicleJitter = useCallback((id: string, latitude: number, longitude: number) => {
    setNearbyVehicles((prev) => prev.map((v) => (v.id === id ? { ...v, latitude, longitude } : v)));
  }, []);

  // Only show simulated nearby cars before a booking is made.
  const showNearbyVehicles = status === 'idle' || status === 'planning';

  // Reset to the "searching" phase every time a new matching cycle starts.
  useEffect(() => {
    if (status === 'matching') {
      setMatchingPhase('searching');
    }
  }, [status]);

  // Keeps this device's own NavigationStore mode in step with rideStore's
  // booking status. RidePlannerSheet already drives IDLE <-> PREVIEW from
  // pickup/destination selection (and unmounts once status leaves
  // idle/planning), so this only owns the PREVIEW -> MATCHING edge and its
  // reverse — MATCHING+ once a driver is matched is handed off to
  // app/(customer)/trip.tsx, which continues the same replay pattern from
  // wherever this leaves it.
  //
  // A driver cancellation brings an assigned booking back to 'matching' while
  // the mode is still DRIVER_TO_PICKUP / ARRIVED_PICKUP; the engine only
  // allows those to go to IDLE, so step back through IDLE -> PREVIEW ->
  // MATCHING. The same pre-pickup modes go to IDLE when 2Go ends the booking.
  useEffect(() => {
    const isPrePickupMode = (mode: NavigationMode) =>
      mode === NavigationMode.DRIVER_TO_PICKUP || mode === NavigationMode.ARRIVED_PICKUP;

    if (status === 'matching') {
      if (isPrePickupMode(useNavigationStore.getState().mode)) {
        safeTransition(() => navigation.cancel());
      }
      if (useNavigationStore.getState().mode === NavigationMode.IDLE && pickup && destination) {
        // Defensive: normally already PREVIEW by the time a booking is
        // confirmed (RidePlannerSheet's own effect got there first) — this
        // only matters if requestRide() somehow won the race.
        safeTransition(() =>
          navigation.preview(
            { latitude: pickup.latitude, longitude: pickup.longitude },
            { latitude: destination.latitude, longitude: destination.longitude }
          )
        );
      }
      safeTransition(() => navigation.requestMatch());
      return;
    }

    if (status === 'idle' || status === 'planning') {
      const mode = useNavigationStore.getState().mode;
      if (mode === NavigationMode.MATCHING || isPrePickupMode(mode)) {
        safeTransition(() => navigation.cancel());
      }
    }
  }, [status, pickup, destination, navigation]);

  // Tell the customer when 2Go ended the search or the booking. The
  // driver-cancelled message is shown in MatchingOverlay itself.
  useEffect(() => {
    if (dispatchNotice === 'no_drivers') {
      Alert.alert(
        'No drivers available',
        'No drivers are available near you right now. Please try again in a few minutes.'
      );
      clearDispatchNotice();
    } else if (dispatchNotice === 'ride_cancelled') {
      Alert.alert('Ride cancelled', 'This ride was cancelled by 2Go. You can request a new ride.');
      clearDispatchNotice();
    } else if (dispatchNotice === 'invalid_location') {
      Alert.alert('Check your locations', 'Set a valid pickup point and destination, then request your ride again.');
      clearDispatchNotice();
    } else if (dispatchNotice === 'request_failed') {
      Alert.alert("Couldn't request your ride", 'Your ride was not booked. Please check your connection and try again.');
      clearDispatchNotice();
    }
  }, [dispatchNotice, clearDispatchNotice]);

  // Booking recovery after a restart or crash (local first, shared with
  // Discover, the landing screen): rideStore re-attaches realtime + polling
  // and opens the trip screen itself when a driver is assigned; the effects
  // above move the engine for the matching state.
  const customerId = useBookingRecovery();

  // Recovery of a booking this device recorded: while it is being checked
  // (or waiting for the network) the booking form is replaced by a status
  // card, so a booking that still exists never looks lost.
  const bookingRecoveryState = useRideStore((s) => s.bookingRecoveryState);
  const retryBookingRecovery = useRideStore((s) => s.retryBookingRecovery);
  const deliveryRecoveryState = useDeliveryStore((s) => s.deliveryRecoveryState);

  // Calculate H3 Grid (Radius 2 as requested)
  const h3Grid = React.useMemo(() => {
    if (!customerHex9) return [];
    try {
      // getNearbyHexes(hex, 2) returns center + 2 rings (19 total hexagons)
      const ring = useRideStore.getState().customerHex9
        ? getNearbyHexes(useRideStore.getState().customerHex9!, 2)
        : [];
      return ring;
    } catch (e) {
      return [];
    }
  }, [customerHex9]);

  // Handle re-center to user location

  const handleRecenter = useCallback(async () => {
    try {
      // A single fresh read via GPSManager (the only file allowed to talk to
      // expo-location directly — see GPSManager.ts). GPSManager already
      // falls back to the last known fix internally if a fresh High-accuracy
      // read is unsatisfied, matching this button's previous behaviour.
      const fix = await GPSManager.getCurrentFix('customerBalanced');

      // Camera Rules (AGENTS.md): screens never call animateCamera/
      // animateToRegion themselves — this map is already attached to
      // CameraController (see the useFocusEffect above), so the recenter
      // request goes through its one-shot recenterOnLocation instead.
      if (fix) {
        recenterOnLocation(fix.coordinate);
      }
    } catch {
      // Silently ignore — re-centering is a non-critical convenience action.
    }
  }, []);

  // Handle ride request
  const handleRequestRide = useCallback(async () => {
    try {
      await requestRide();
    } catch (error) {
      console.error('Failed to request ride:', error);
      setStatus('idle');
    }
  }, [requestRide, setStatus]);

  // Handle cancel during matching
  const handleCancelMatching = useCallback(() => {
    setStatus('idle');
  }, [setStatus]);

  // Handle cancel trip - show modal
  const handleCancelTrip = useCallback(() => {
    setShowCancellationModal(true);
  }, []);

  // Handle confirmed cancellation
  const handleConfirmCancellation = useCallback((reason: CancellationReason, note?: string) => {
    cancelRide(reason, note);
    setShowCancellationModal(false);
  }, [cancelRide]);

  const handleEndTrip = useCallback(() => {
    completeRide();
  }, [completeRide]);

  // Active-trip map dragging (see isActiveTripMapDragging), with a small
  // delay to avoid flickering. Not wired up during booking at all.
  const dragTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clean up timeout on unmount
  React.useEffect(() => {
    return () => {
      if (dragTimeoutRef.current) {
        clearTimeout(dragTimeoutRef.current);
      }
    };
  }, []);

  const handleMapDragStart = useCallback(() => {
    if (dragTimeoutRef.current) {
      clearTimeout(dragTimeoutRef.current);
      dragTimeoutRef.current = null;
    }
    setIsActiveTripMapDragging(true);
  }, []);

  const handleMapDragEnd = useCallback(() => {
    if (dragTimeoutRef.current) {
      clearTimeout(dragTimeoutRef.current);
    }
    // Delay the appearance of the card to ensure map has settled
    // and user has finished their interaction
    dragTimeoutRef.current = setTimeout(() => {
      setIsActiveTripMapDragging(false);
      dragTimeoutRef.current = null;
    }, 1200); // 1.2 second delay feels premium and avoids "re-pop up" issues
  }, []);

  // Handle map type toggle
  const toggleMapType = () => {
    setMapType(prev => {
      if (prev === 'standard') return 'terrain';
      if (prev === 'terrain') return 'hybrid';
      return 'standard';
    });
  };

  // Determine if we should show pickup marker
  // Only show if destination is set, ride is active/matching, or user manually picked a location
  const shouldShowPickupMarker = !!destination || status === 'matching' || status === 'active' || isPickupManual;
  const pickupToDisplay = (shouldShowPickupMarker || activeTrip) ? (activeTrip?.pickup || pickup) : undefined;

  // The blue live-location dot is only rendered in these statuses.
  const showUserMarker = status === 'idle' || status === 'planning' || status === 'matching';

  // Hide the plain pickup pin when it sits on top of the blue GPS dot —
  // otherwise the same live location gets two markers. Pickup (raw GPS) and
  // userLocation (road-snapped GPS) come from independent fixes, so allow a
  // small tolerance instead of requiring exactly equal coordinates.
  const pickupMatchesUserLocation =
    showUserMarker &&
    !!pickupToDisplay &&
    !!userLocation &&
    calculateDistanceMeters(
      pickupToDisplay.latitude,
      pickupToDisplay.longitude,
      userLocation.latitude,
      userLocation.longitude
    ) <= PICKUP_LIVE_LOCATION_MATCH_METERS;

  // Debug logging for H3
  useEffect(() => {
    if (h3DebugMode && customerHex9 && (status === 'matching' || status === 'planning')) {
      const nearby = findNearbyDrivers(customerHex9);
      console.log(`[H3 DEBUG] Discovered ${nearby.length} drivers near ${customerHex9}`);
      nearby.forEach(d => console.log(` - Driver ${d.id} at ${d.hex9}`));
    }
  }, [h3DebugMode, customerHex9, status]);

  // Determine if we should show route on map
  const showRoute = (status === 'active' || (!!pickup && !!destination && routeCoordinates.length > 0)) && activeTrip?.status !== 'waiting';

  // Hands camera ownership to CameraController only for the two modes this
  // migration covers (PREVIEW/MATCHING) — Map's own internal
  // fitToCoordinates/animateToRegion effects stay in charge everywhere else
  // (idle "center on me", active-trip driver-follow), unchanged from before.
  // Also true from the render where both booking endpoints are set but the
  // planner's effect hasn't switched to PREVIEW yet, so Map's internal
  // markers-only fitToCoordinates can't fire one competing fit first —
  // CameraController's route fit owns that framing.
  const bookingEndpointsSelected = (status === 'idle' || status === 'planning') && !!pickup && !!destination;
  const engineOwnsCamera =
    navigationMode === NavigationMode.PREVIEW || navigationMode === NavigationMode.MATCHING || bookingEndpointsSelected;

  // The booking card is fixed (see bookingCardLayout.ts); the Back and
  // Recenter buttons sit a fixed gap above it and never move with map
  // gestures. Other states keep their previous fixed offsets.
  const isActiveTrip = status === 'active';
  const showsPlannerCard =
    (status === 'idle' || status === 'planning') && bookingRecoveryState === 'idle' && deliveryRecoveryState === 'idle';
  const bookingCardHeight = useBookingCardHeight();
  const floatingButtonsBottom = showsPlannerCard ? bookingCardHeight + 16 : isActiveTrip ? 360 : 420;

  // Formatted arrival time shown on the destination map marker once a route
  // duration is known.
  const now = useNow();
  const arrivalTime = useMemo(() => {
    if (!destination || !routeDurationMinutes) return null;
    const arrival = new Date(now + routeDurationMinutes * 60000);
    return arrival.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }, [destination, routeDurationMinutes, now]);

  return (
    <SafeAreaView className="flex-1 bg-background" edges={['top']}>
      <StatusBar barStyle="dark-content" />

      {/* Map base layer - absolutely positioned at z-index 0 */}
      <View style={styles.mapContainer} pointerEvents="box-none" onLayout={handleMapLayout}>
        <Map
          ref={mapRef}
          userLocation={userLocation || undefined}
          pickup={pickupToDisplay || undefined}
          destination={activeTrip?.destination || destination || undefined}
          arrivalTime={arrivalTime}
          disableInternalCamera={engineOwnsCamera}

          showRoute={showRoute}
          customerHex9={customerHex9}
          showH3Grid={showH3Grid}
          h3Grid={h3Grid}
          routeCoordinates={routeCoordinates.length > 0 ? routeCoordinates : undefined}
          showUserMarker={showUserMarker}
          showSearchPulse={status === 'matching' && matchingPhase === 'searching'}
          hidePickupPin={pickupMatchesUserLocation}
          isLiveLocation={!isPickupManual && showUserMarker}
          vehicles={showNearbyVehicles ? nearbyVehicles : undefined}
          mapType={mapType}
          onMapReady={handleMapReady}
          onPanDrag={isActiveTrip ? handleMapDragStart : undefined}
          onRegionChangeComplete={isActiveTrip ? handleMapDragEnd : undefined}
        />

        {/* Checkpoint 1 — informational only. Dismissible; never blocks the
            screen or booking. Left/right inset stops it colliding with the
            floating map-type/H3 toggle column on the right. */}
        {showServiceAreaBanner && (
          <View
            className="absolute left-4 right-20 bg-warning/15 border border-warning/40 rounded-3xl px-4 py-3 flex-row items-center gap-3"
            style={{ top: insets.top + 8, zIndex: 20 }}
          >
            <Ionicons name="information-circle" size={20} color={colors.primary} />
            <Text className="flex-1 text-primary text-xs leading-4">
              You&apos;re outside our service area, but you can still book a ride for a pickup location within coverage.
            </Text>
            <Pressable onPress={() => setShowServiceAreaBanner(false)} hitSlop={8}>
              <Ionicons name="close" size={18} color={colors.primary} />
            </Pressable>
          </View>
        )}

        {/* Drivers for the idle micro-movement of simulated nearby vehicles
            (non-visual — each just nudges its own marker's coordinate) */}
        {showNearbyVehicles &&
          baseNearbyVehicles.map((vehicle) => (
            <VehicleIdleJitter
              key={vehicle.id}
              id={vehicle.id}
              baseLat={vehicle.latitude}
              baseLng={vehicle.longitude}
              onJitter={handleVehicleJitter}
            />
          ))}

        {/* Back Button - floats above the bottom sheet, returns to Discover.
            Suppressed only during the matching overlay's "searching" phase
            (MatchingOverlay.tsx renders its own back button there, wired to
            onCancel so it actually tears down the pending order instead of
            just navigating away from it) -- every other state (idle,
            planning, the matching overlay's "expanded" widen-search phase,
            which has no back button of its own, and an active trip) still
            shows this one, unchanged. See audit 52. */}
        {!(status === 'matching' && matchingPhase === 'searching') && (
          <View
            className="absolute left-4"
            style={{ bottom: floatingButtonsBottom, zIndex: 15 }}
          >
            <BackButton onPress={() => router.back()} />
          </View>
        )}

        {/* Floating Controls Container (Vertical Stack) */}
        <View
          className="absolute right-4 items-center gap-4"
          style={{
            top: insets.top + (status === 'active' ? 10 : 60),
            zIndex: 10
          }}
        >
          {/* H3 Grid Toggle Button — debug-only, never shown to customers */}
          {h3DebugMode && (
            <Pressable
              onPress={() => setShowH3Grid(!showH3Grid)}
              className={`w-12 h-12 rounded-full items-center justify-center shadow-md ${showH3Grid ? 'bg-red-500' : 'bg-white'}`}
            >
              <Ionicons
                name={showH3Grid ? 'grid' : 'grid-outline'}
                size={24}
                color={showH3Grid ? '#FFFFFF' : '#26344F'}
              />
            </Pressable>
          )}

          {/* Map Type Toggle */}
          <Pressable
            onPress={toggleMapType}
            className="bg-white w-12 h-12 rounded-full items-center justify-center shadow-md"
            style={{
              shadowColor: '#000',
              shadowOffset: { width: 0, height: 2 },
              shadowOpacity: 0.2,
              shadowRadius: 3,
              elevation: 5
            }}
          >
            <Ionicons
              name={mapType === 'standard' ? 'map-outline' : mapType === 'terrain' ? 'layers-outline' : 'globe-outline'}
              size={24}
              color="#26344F"
            />
          </Pressable>
        </View>

        {/* Re-center Button (Bottom Right Positioning for better Thumb Reach) */}
        <View
          className="absolute right-4"
          style={{ bottom: floatingButtonsBottom, zIndex: 15 }}
        >
          <View
            className="bg-white p-0.5 rounded-full shadow-lg"
            style={{
              shadowColor: '#000',
              shadowOffset: { width: 0, height: 4 },
              shadowOpacity: 0.2,
              shadowRadius: 8,
              elevation: 10
            }}
          >
            <IconButton
              icon="locate"
              variant="ghost"
              size="lg"
              onPress={handleRecenter}
              onLongPress={toggleH3DebugMode}
            />
          </View>
        </View>

        {/* H3 Debug Overlay */}
        {h3DebugMode && (
          <View
            className="absolute top-16 left-4 right-4 bg-black/70 p-3 rounded-xl border border-blue-500/50"
            style={{ zIndex: 100 }}
          >
            <View className="flex-row justify-between items-center mb-1">
              <Text className="text-blue-400 font-bold text-xs uppercase tracking-widest">H3 Spatial Debug</Text>
              <View className="bg-red-500 px-1.5 py-0.5 rounded">
                <Text className="text-white text-[10px] font-bold">LIVE</Text>
              </View>
            </View>
            <View className="flex-row items-center gap-2">
              <Ionicons name="cube-outline" size={14} color="#60A5FA" />
              <Text className="text-white font-mono text-sm">{customerHex9 || 'Calculating...'}</Text>
            </View>
            <Text className="text-blue-200/60 text-[10px] mt-1 italic">
              * Resolution: 9 (≈170m) | Search radius: 6 rings
            </Text>
          </View>
        )}

        {/* Province Label */}
        <ProvinceLabel province={province} loading={locationLoading} />
      </View>

      {/* Overlay layer - rides on top of map */}
      <KeyboardAvoidingView
        style={styles.overlayContainer}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={0}
        pointerEvents="box-none"
      >
        {/* Ride planner (shown when idle or planning) — Taxi and Delivery
            each get their own bottom sheet; see DeliveryPlannerSheet for the
            "Send a package" screen. Neither touches the other's file. */}
        {status === 'idle' && bookingRecoveryState !== 'idle' ? (
          <BookingRecoveryCard state={bookingRecoveryState} service="taxi" onRetry={retryBookingRecovery} />
        ) : status === 'idle' && deliveryRecoveryState !== 'idle' ? (
          <BookingRecoveryCard
            state={deliveryRecoveryState}
            service="delivery"
            onRetry={() => customerId && retryDeliveryRecovery(customerId)}
          />
        ) : (status === 'idle' || status === 'planning') && (
          mode === 'delivery' ? (
            <DeliveryPlannerSheet />
          ) : (
            <RidePlannerSheet onRequestRide={handleRequestRide} />
          )
        )}

        {/* Matching overlay */}
        {status === 'matching' && (
          <MatchingOverlay onCancel={handleCancelMatching} onPhaseChange={setMatchingPhase} />
        )}

        {/* Active trip card */}
        {status === 'active' && activeTrip && (
          <ActiveTripCard
            trip={activeTrip}
            onEndTrip={handleEndTrip}
            onCancelTrip={handleCancelTrip}
            isMapDragging={isActiveTripMapDragging}
          />
        )}

        {/* Cancellation modal */}
        <CancellationModal
          visible={showCancellationModal}
          onClose={() => setShowCancellationModal(false)}
          onConfirm={handleConfirmCancellation}
          driverName={activeTrip?.driver.name}
        />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  mapContainer: {
    ...StyleSheet.absoluteFill,
    zIndex: 0,
  },
  overlayContainer: {
    ...StyleSheet.absoluteFill,
    zIndex: 10,
  },
});

