import { NavigationMap } from '@/components/navigation';
import { useShallow } from 'zustand/react/shallow';
import { Button, Card, IconButton, SkeletonBox } from '@/components/ui';
import { recenterOnLocation } from '@/navigation/NavigationEngine/CameraController';
import * as GPSManager from '@/navigation/NavigationEngine/GPSManager';
import { useNavigation } from '@/navigation/NavigationEngine/hooks/useNavigation';
import { useDriverGpsLocation, useDriverLocation, useFollowMode, useNavigationMode } from '@/navigation/NavigationEngine/NavigationHooks';
import { NavigationMode } from '@/navigation/NavigationEngine/NavigationModes';
import { safeTransition } from '@/navigation/NavigationEngine/safeTransition';
import { useDriverStore, useUserStore } from '@/state';
import { useFocusEffect, useNavigation as useRootNavigation, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StatusBar, Text, View } from 'react-native';
import { colors } from '@/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { DashboardStats, OnlineToggle } from './components';
import { RequestCard } from './requests';
import type { RecoveredTripStatus, TripEndedNotice } from '@/state/driverStore';

/** Title and message for each way an active trip can end without completing. */
const TRIP_ENDED_MESSAGES: Record<TripEndedNotice, [string, string]> = {
  customer_cancelled: ['Ride cancelled', "The customer cancelled this ride. You're available for new requests."],
  cancel_confirmed: ['Ride cancelled', "Your cancellation went through. You're available for new requests."],
  order_unavailable: ['Ride no longer available', "This ride is no longer assigned to you. You're available for new requests."],
  trip_completed: ['Trip already completed', 'This trip was already completed. Check your wallet for the earnings.'],
};

/** What the driver is doing at each active-trip step (dashboard's return-to-trip surface). */
const ACTIVE_STEP_LABELS: Record<RecoveredTripStatus, string> = {
  navigating_to_pickup: 'Heading to pickup',
  arrived: 'Waiting at pickup',
  in_progress: 'Heading to drop-off',
};

/**
 * Driver Dashboard Screen
 * Shows real-time Google Map with car tracking and incoming requests
 */
export function DriverDashboard() {
  const router = useRouter();
  const driverAccount = useUserStore((state) => state.driverAccount);
  const {
    isOnline,
    goOnline,
    goOffline,
    stats,
    incomingRequests,
    isRequestsLoading,
    acceptRequest,
    declineRequest,
    updateLocation,
    tripEndedNotice,
    clearTripEndedNotice,
    restoreActiveTrip,
    syncOfflineStatus,
    currentTrip,
    tripStatus,
    recoveredTripStatus,
    clearRecoveredTrip,
    tripRecoveryState,
    retryTripRecovery,
  } = useDriverStore(
    useShallow((s) => ({ isOnline: s.isOnline, goOnline: s.goOnline, goOffline: s.goOffline, stats: s.stats, incomingRequests: s.incomingRequests, isRequestsLoading: s.isRequestsLoading, acceptRequest: s.acceptRequest, declineRequest: s.declineRequest, updateLocation: s.updateLocation, tripEndedNotice: s.tripEndedNotice, clearTripEndedNotice: s.clearTripEndedNotice, restoreActiveTrip: s.restoreActiveTrip, syncOfflineStatus: s.syncOfflineStatus, currentTrip: s.currentTrip, tripStatus: s.tripStatus, recoveredTripStatus: s.recoveredTripStatus, clearRecoveredTrip: s.clearRecoveredTrip, tripRecoveryState: s.tripRecoveryState, retryTripRecovery: s.retryTripRecovery })),
  );
  const navigation = useNavigation();

  // Back on the dashboard (e.g. from another tab): check for an offer now
  // rather than waiting for the next realtime hint or poll tick. The store
  // ignores this while offline or on a trip, and never overlaps two reads.
  useFocusEffect(
    React.useCallback(() => {
      void useDriverStore.getState().pollDispatchOffer();
    }, []),
  );

  // The active trip ended without the driver completing it (driverStore's
  // assigned-order watcher): put the engine back to IDLE and say why, once.
  useEffect(() => {
    if (!tripEndedNotice) return;
    safeTransition(() => navigation.cancel());
    const [title, message] = TRIP_ENDED_MESSAGES[tripEndedNotice];
    Alert.alert(title, message);
    clearTripEndedNotice();
  }, [tripEndedNotice, clearTripEndedNotice, navigation]);

  // Opens the screen for the active trip's current step. The engine is walked
  // through the same legal edges a live accept uses (each step guarded on its
  // own, so a mode that is already further along just no-ops).
  const openActiveTrip = React.useCallback(
    (step: RecoveredTripStatus) => {
      const trip = useDriverStore.getState().currentTrip;
      if (!trip) return;
      safeTransition(() => navigation.preview(trip.pickup, trip.destination));
      safeTransition(() => navigation.requestMatch());
      safeTransition(() => navigation.driverToPickup());
      if (step === 'in_progress') {
        safeTransition(() => navigation.arrivedAtPickup());
        safeTransition(() => navigation.startTrip());
        router.push('/(driver)/trip');
      } else {
        if (step === 'arrived') safeTransition(() => navigation.arrivedAtPickup());
        router.push('/(driver)/navigation');
      }
    },
    [navigation, router]
  );

  // Active-trip recovery on startup, local first: only a trip this device
  // recorded (accepted or being accepted) is verified -- one read of that
  // order, whatever the driver's online status. No record, no orders query
  // (bar a one-off check per device). A failed check is retried by the
  // store with backoff and on every return to the foreground. A recovered
  // trip is never opened automatically: the active-trip surface below offers
  // "Resume ride", so the driver decides when to go back to it.
  const driverId = driverAccount?.id;
  useEffect(() => {
    if (!driverId) return;
    void restoreActiveTrip(driverId).then((outcome) => {
      // Confirmed no trip: bring the server's driver_status in line with this
      // app's offline start, so no offers go to a driver who can't see them
      // (no-op if already online here or already synced this session).
      if (outcome === 'none') void syncOfflineStatus(driverId);
    });
  }, [driverId, restoreActiveTrip, syncOfflineStatus]);

  // Resume works whatever the online status: trip actions and telemetry don't
  // depend on it, and dispatch never offers a second job to a driver who
  // already has one, so the driver's online state is left exactly as it is.
  const handleResumeTrip = React.useCallback(
    (step: RecoveredTripStatus) => {
      clearRecoveredTrip();
      openActiveTrip(step);
    },
    [clearRecoveredTrip, openActiveTrip]
  );

  // The driver left the trip screens (back gesture, tab bar) while still
  // assigned: the dashboard offers the way back instead of a bare map.
  const activeStep: RecoveredTripStatus | null =
    currentTrip && (tripStatus === 'navigating_to_pickup' || tripStatus === 'arrived' || tripStatus === 'waiting' || tripStatus === 'in_progress')
      ? tripStatus === 'waiting' ? 'arrived' : tripStatus
      : null;
  // A recorded trip is still being verified (or waiting for the network):
  // shown instead of the offline/request surfaces so nothing suggests the
  // trip is gone.
  const isRecoveringTrip = !activeStep && tripRecoveryState !== 'idle';

  // Hides the bottom tab bar while an incoming request is on screen -- its
  // countdown and Accept/Decline buttons must sit fully on top of (never
  // behind or squeezed above) the tab bar, same setOptions pattern as
  // CustomerHome's "Send a package" overlay. Restored as soon as the offer
  // list empties (accepted, declined or expired) or the dashboard is left.
  const rootNavigation = useRootNavigation();
  const hasIncomingRequest = isOnline && !activeStep && incomingRequests.length > 0;
  useEffect(() => {
    (rootNavigation.setOptions as (options: Record<string, unknown>) => void)({
      tabBarStyle: hasIncomingRequest ? { display: 'none' } : undefined,
    });
    return () => {
      (rootNavigation.setOptions as (options: Record<string, unknown>) => void)({ tabBarStyle: undefined });
    };
  }, [hasIncomingRequest, rootNavigation]);

  // Engine-owned — read from NavigationStore, not mirrored into local state
  // (matches app/(driver)/navigation.tsx's/trip.tsx's migration pattern).
  // NavigationProvider (mounted once at the app root) already forwards
  // every GPSManager fix into this once GPS is acquired below. Heading
  // isn't read here — <NavigationMap/> already reads it from the store
  // internally to render the car marker, this screen has no other use for it.
  const driverLocation = useDriverLocation();
  // The real GPS position (never matched onto a route) — what gets published
  // to the drivers table; driverLocation is the on-map position.
  const driverGpsLocation = useDriverGpsLocation();
  // Whether the camera is actively auto-following (true) or the driver
  // panned away into FREE_EXPLORE (false) — <NavigationMap/>'s own gesture
  // handling already owns this transition (pan -> enterFreeExplore() -> a
  // 7s timer -> recenter()), so no screen-local auto-follow timer is needed.
  const followMode = useFollowMode();
  const navigationMode = useNavigationMode();
  const isIdleMode = navigationMode === NavigationMode.IDLE || navigationMode === NavigationMode.OFFLINE;
  const [isFocused, setIsFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setIsFocused(true);
      return () => setIsFocused(false);
    }, [])
  );

  // GPS acquisition lifecycle only — goes entirely through GPSManager, the
  // only file allowed to create a location subscription
  // (src/navigation/NavigationEngine/GPSManager.ts).
  useEffect(() => {
    if (!isOnline) return;

    GPSManager.acquire('foreground', 'driverBestNavigation').catch((error) => {
      if (__DEV__) {
        console.warn('[DriverDashboard] GPS acquisition failed:', error);
      }
    });

    return () => {
      GPSManager.release();
    };
  }, [isOnline]);

  // Bridges the engine's live driverLocation into driverStore's persisted
  // position (hex9/nearbyHexes/incomingRequests recompute on every call) —
  // same bridge app/(driver)/trip.tsx already uses; NavigationStore
  // intentionally isn't written back to driverStore on its own
  // (Architecture.md's "Relationship to existing stores").
  useEffect(() => {
    if (driverGpsLocation) {
      updateLocation(driverGpsLocation.latitude, driverGpsLocation.longitude);
    }
  }, [driverGpsLocation, updateLocation]);

  // Camera follow, engine-owned: CameraController has no per-mode opinion
  // for IDLE/OFFLINE (no active trip to frame), so this re-centers on every
  // fix directly via CameraController.recenterOnLocation — the same
  // one-shot primitive CustomerHome's recenter button uses — instead of
  // calling animateToRegion() itself. Gated on followMode (owned by
  // <NavigationMap/>'s own pan-gesture handling below) so panning away
  // pauses following exactly as before, without a second, screen-local
  // auto-follow timer duplicating that mechanism.
  //
  // Only while this screen is focused and no trip is being navigated: the
  // dashboard stays mounted under the pickup/trip screens, and
  // recenterOnLocation() drives whichever map is attached, so without this
  // gate it re-centred the trip camera north-up on every fix.
  useEffect(() => {
    if (isFocused && isIdleMode && driverLocation && followMode) {
      recenterOnLocation(driverLocation);
    }
  }, [driverLocation, followMode, isFocused, isIdleMode]);



  // Slide-to-go-online/offline: persists driver_status to InsForge first,
  // then (online only) fetches + subscribes to real pending orders matching
  // this driver's vehicle type. The slider only reflects the new state once
  // the InsForge call actually succeeds.
  const handleToggleOnline = async () => {
    if (!driverAccount) return;

    const success = isOnline
      ? await goOffline(driverAccount.id)
      : await goOnline(driverAccount.id, driverAccount.vehicleType);

    if (!success) {
      Alert.alert(
        isOnline ? "Couldn't go offline" : "Couldn't go online",
        'Please check your connection and try again.'
      );
      return;
    }

    // Mirrors driverStore's online/offline flip onto NavigationStore's mode
    // machine (IDLE <-> OFFLINE). Guarded: NavigationStore starts at IDLE,
    // not OFFLINE, so the very first "go online" of a session is a no-op
    // here (IDLE already means "available") rather than an illegal
    // transition — see safeTransition's doc comment.
    safeTransition(() => {
      if (isOnline) navigation.goOffline();
      else navigation.goOnline();
    });
  };

  // Handle ride acceptance and navigate to navigation screen
  const handleAcceptRequest = async (id: string) => {
    if (!driverAccount) return;
    const { trip, errorMessage } = await acceptRequest(id);
    if (trip) {
      // Drives NavigationStore through the same edges a Customer's own
      // booking flow would (IDLE -> PREVIEW -> MATCHING), landing on
      // DRIVER_TO_PICKUP the moment this Driver accepts — per Phase 5C:
      // reusing the existing state machine's legal edges, not inventing one.
      safeTransition(() => {
        navigation.preview(trip.pickup, trip.destination);
        navigation.requestMatch();
        navigation.driverToPickup(driverLocation ?? undefined);
      });
      router.push('/(driver)/navigation');
    } else if (errorMessage) {
      // No message means a second tap while the first accept was in flight.
      Alert.alert("Couldn't accept ride", errorMessage);
    }
  };

  const handleRecenter = React.useCallback(async () => {
    try {
      const fix = await GPSManager.getCurrentFix('driverBestNavigation');
      if (fix) {
        recenterOnLocation(fix.coordinate);
        navigation.recenter(); // exit free explore mode
      } else {
        if (__DEV__) {
          console.warn('[DriverDashboard] GPS acquisition failed: null fix returned');
        }
        Alert.alert('Location unavailable', 'Could not determine your current location.');
      }
    } catch (error) {
      if (__DEV__) {
        console.warn('[DriverDashboard] GPS acquisition failed:', error);
      }
      Alert.alert('Location unavailable', 'Could not determine your current location.');
    }
  }, [navigation]);

  return (
    <View className="flex-1 bg-background">
      <StatusBar barStyle="dark-content" />

      {/* Full-screen map — the engine (CameraController, driven by
          NavigationStore) owns every marker/camera decision this base
          layer renders; the screen no longer passes driver position or
          camera props by hand. */}
      <View className="absolute inset-0">
        <NavigationMap />
      </View>

      <SafeAreaView className="flex-1" edges={['top', 'bottom']} pointerEvents="box-none">
        {/* Header - Minimalist & Centered Status */}
        <View className="px-5 pt-4 pb-2 items-center justify-center flex-row relative" pointerEvents="box-none">
          {/* Status Pill */}
          <View className={`px-5 py-2 rounded-full ${isOnline ? 'bg-success/10' : 'bg-primary/10'} shadow-sm bg-white/95 border border-white/20`}>
            <Text className={`font-bold text-sm ${isOnline ? 'text-success' : 'text-primary uppercase tracking-wider'}`}>
              {isOnline ? "You're Online" : "Currently Offline"}
            </Text>
          </View>

          {/* Fixed Online Toggle at top right */}
          <View className="absolute right-5" pointerEvents="auto">
            <OnlineToggle isOnline={isOnline} onToggle={handleToggleOnline} />
          </View>
        </View>

        {/* Dashboard Stats - Only show when offline */}
        {!isOnline && <DashboardStats />}

        {/* Offline Placeholder Overlay (not while still assigned a trip) */}
        {!isOnline && !activeStep && !isRecoveringTrip && (
          <View className="flex-1 items-center justify-center pointer-events-none px-5 pb-20">
            <View className="bg-white/95 px-6 py-8 rounded-3xl items-center shadow-sm border border-gray-200 w-full max-w-sm">
              <View className="w-16 h-16 rounded-full bg-gray-100 items-center justify-center mb-4">
                <Ionicons name="moon-outline" size={32} color="#9CA3AF" />
              </View>
              <Text className="text-xl font-bold text-primary mb-2">You&apos;re Offline</Text>
              <Text className="text-sm text-gray-500 text-center leading-relaxed">
                Toggle online to start receiving ride requests.
              </Text>
            </View>
          </View>
        )}

        {/* Re-center Button (Locator Icon) */}
        <View
          className="absolute right-5"
          style={{
            bottom: activeStep ? 240 : isOnline ? (incomingRequests.length > 0 ? 300 : 120) : 320,
            zIndex: 15
          }}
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
            />
          </View>
        </View>

        {/* Active trip still assigned: one flat surface leading back to it */}
        {activeStep && currentTrip && (
          <View className="flex-1 justify-end px-5 pb-4" pointerEvents="box-none">
            <Card variant="default" padding="md" radius="2xl" pointerEvents="auto">
              <Text className="text-xs font-semibold text-secondary uppercase tracking-wider mb-1">
                {currentTrip.orderType === 'delivery' ? 'Active delivery' : 'Active trip'}
              </Text>
              <Text className="text-base font-bold text-primary mb-1">{ACTIVE_STEP_LABELS[activeStep]}</Text>
              <Text className={`text-sm text-secondary ${recoveredTripStatus ? 'mb-1' : 'mb-4'}`} numberOfLines={1}>
                {activeStep === 'in_progress' ? currentTrip.destination.address : currentTrip.pickup.address}
              </Text>
              {/* Just restored after a restart: say so, and (before pickup)
                  that an unattended ride is released back to dispatch. */}
              {recoveredTripStatus && (
                <Text className="text-xs text-secondary mb-4">
                  {activeStep === 'in_progress'
                    ? 'Restored after the app closed.'
                    : 'Restored after the app closed. Resume soon so it stays assigned to you.'}
                </Text>
              )}
              <Button variant="accent" fullWidth onPress={() => handleResumeTrip(activeStep)}>
                {recoveredTripStatus ? 'Resume ride' : 'Return to trip'}
              </Button>
            </Card>
          </View>
        )}

        {/* Recorded trip being verified / waiting for the network: one flat surface */}
        {isRecoveringTrip && (
          <View className="flex-1 justify-end px-5 pb-4" pointerEvents="box-none">
            <Card variant="default" padding="md" radius="2xl" pointerEvents="auto">
              <Text className="text-xs font-semibold text-secondary uppercase tracking-wider mb-1">Active trip</Text>
              <View className="flex-row items-center mb-1">
                {tripRecoveryState === 'verifying' && (
                  <ActivityIndicator size="small" color={colors.accent} className="mr-2" />
                )}
                <Text className="text-base font-bold text-primary">
                  {tripRecoveryState === 'verifying' ? 'Restoring your trip…' : 'Reconnecting…'}
                </Text>
              </View>
              <Text className={`text-sm text-secondary ${tripRecoveryState === 'reconnecting' ? 'mb-4' : ''}`}>
                {tripRecoveryState === 'verifying'
                  ? 'Checking with 2Go that this trip is still assigned to you.'
                  : "Can't reach 2Go right now. Your trip is kept and we'll keep retrying."}
              </Text>
              {tripRecoveryState === 'reconnecting' && (
                <Button variant="accent" fullWidth onPress={retryTripRecovery}>
                  Try again
                </Button>
              )}
            </Card>
          </View>
        )}

        {/* Dynamic Overlay for Requests */}
        <View className="flex-1 justify-end" pointerEvents="box-none">
          {isOnline && !activeStep && !isRecoveringTrip && (
            // Capped at the space actually left inside the safe area (below
            // the header, above the bottom inset) -- never a fixed share of
            // it, and never painting past it. Each card shrinks to fit and
            // scrolls its own details internally, so Accept/Decline always
            // stay on screen.
            <View className="max-h-full" pointerEvents="box-none">
              <View className="shrink" pointerEvents="box-none">
                {isRequestsLoading && incomingRequests.length === 0 ? (
                  [0, 1].map((i) => (
                    <View key={i} className="mb-4 px-5" pointerEvents="none">
                      <Card variant="default" padding="none" radius="2xl">
                        <View className="flex-row items-center justify-between p-4 bg-accent/5 border-b border-gray-100">
                          <View className="flex-row items-center">
                            <SkeletonBox width={40} height={40} borderRadius={20} />
                            <View className="ml-3">
                              <SkeletonBox width={120} height={14} borderRadius={4} />
                            </View>
                          </View>
                          <SkeletonBox width={48} height={48} borderRadius={24} />
                        </View>
                        <View className="p-4">
                          <SkeletonBox width="80%" height={12} borderRadius={4} style={{ marginBottom: 12 }} />
                          <SkeletonBox width="60%" height={12} borderRadius={4} />
                        </View>
                      </Card>
                    </View>
                  ))
                ) : (
                  incomingRequests.map((request) => (
                    <View key={request.id} className="shrink" pointerEvents="auto">
                      <RequestCard
                        request={request}
                        onAccept={handleAcceptRequest}
                        onDecline={declineRequest}
                      />
                    </View>
                  ))
                )}
              </View>
            </View>
          )}
        </View>
      </SafeAreaView>
    </View>
  );
}

