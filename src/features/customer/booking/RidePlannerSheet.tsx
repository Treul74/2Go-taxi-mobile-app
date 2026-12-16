import { USER_LOCATION_COLOR } from '@/components/map/markers';
import { useShallow } from 'zustand/react/shallow';
import { Button, IconButton, Input } from '@/components/ui';
import { useCurrentLocation } from '@/hooks/useCurrentLocation';
import { formatDisplayAddress } from '@/lib';
import { useNavigation } from '@/navigation/NavigationEngine/hooks/useNavigation';
import { NavigationMode } from '@/navigation/NavigationEngine/NavigationModes';
import { useNavigationStore } from '@/navigation/NavigationEngine/NavigationStore';
import { fetchRoute } from '@/navigation/NavigationEngine/RouteEngine';
import { safeTransition } from '@/navigation/NavigationEngine/safeTransition';
import type { LatLng } from '@/navigation/NavigationEngine/types';
import { useRideStore, useUserStore } from '@/state';
import type { Location, PaymentMethod, SavedAddress } from '@/types';
import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BookForSomeoneModal } from './BookForSomeoneModal';
import { InstructionsModal } from './InstructionsModal';
import { LocationSearchModal } from './LocationSearchModal';
import { MapPickerModal } from './MapPickerModal';
import { ScheduleRideModal } from './ScheduleRideModal';
import { isCurrentRouteSelection, locationKey, routeSelectionKey } from './routeSelection';
import { useBookingCardLayout } from './useBookingCardLayout';

import { VehicleCarousel } from './VehicleCarousel';

interface RidePlannerSheetProps {
  onRequestRide: () => void;
}

/**
 * Main ride planning card (Fixed position, no dragging)
 * Contains mode toggle, vehicle selection, and ride options
 */
// Payment method config. Only cash can be settled today: there is no payment
// capture for mobile money or card yet, and the server refuses non-cash
// bookings (payment_method_enabled()). Flip `available` together with the
// server function once payment capture exists.
const paymentMethods: { id: PaymentMethod; label: string; icon: keyof typeof Ionicons.glyphMap; available: boolean }[] = [
  { id: 'cash', label: 'Cash', icon: 'cash-outline', available: true },
  { id: 'mobile_money', label: 'Mobile Money', icon: 'phone-portrait-outline', available: false },
  { id: 'card', label: 'Card', icon: 'card-outline', available: false },
];

export function RidePlannerSheet({ onRequestRide }: RidePlannerSheetProps) {
  const insets = useSafeAreaInsets();

  // Get current location
  const { location: currentLocation, loading: locationLoading, error: locationError, province } = useCurrentLocation();

  // Navigation Engine — drives PREVIEW mode's camera (AutoFit) alongside
  // this sheet's own pickup/destination selection. See the route-fetch
  // effect below for how it's kept in sync.
  const navigation = useNavigation();

  // Modals state
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showOptionsModal, setShowOptionsModal] = useState(false);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [showPickupSearchModal, setShowPickupSearchModal] = useState(false);
  const [showDestinationSearchModal, setShowDestinationSearchModal] = useState(false);
  const [mapPickerMode, setMapPickerMode] = useState<'pickup' | 'destination'>('pickup');

  // Ride options modals
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [showBookForSomeoneModal, setShowBookForSomeoneModal] = useState(false);
  const [showInstructionsModal, setShowInstructionsModal] = useState(false);

  // Input state
  const [destinationQuery, setDestinationQuery] = useState('');
  const [pickupQuery, setPickupQuery] = useState('');

  // One stable height, fixed at the bottom — never driven by map gestures or
  // by async content; overflow scrolls inside. Its measured height is
  // reported to CameraController so the route fit stays above the card.
  const cardLayout = useBookingCardLayout();

  // User state
  const savedAddresses = useUserStore((state) => state.savedAddresses);

  // Ride state
  const {
    selectedVehicle,
    setVehicle,
    vehicleOptions,
    paymentMethod,
    setPaymentMethod,
    scheduledFor,
    setScheduledFor,
    bookingFor,
    setBookingFor,
    driverInstructions,
    setDriverInstructions,
    pickup,
    isPickupManual,
    pickupServiceAreaAvailable,
    destination,
    setPickup,
    setDestination,
    setRouteData,
    clearRoute,
    calculateVehicleFares,
    isFareCalculating,
  } = useRideStore(
    useShallow((s) => ({ selectedVehicle: s.selectedVehicle, setVehicle: s.setVehicle, vehicleOptions: s.vehicleOptions, paymentMethod: s.paymentMethod, setPaymentMethod: s.setPaymentMethod, scheduledFor: s.scheduledFor, setScheduledFor: s.setScheduledFor, bookingFor: s.bookingFor, setBookingFor: s.setBookingFor, driverInstructions: s.driverInstructions, setDriverInstructions: s.setDriverInstructions, pickup: s.pickup, isPickupManual: s.isPickupManual, pickupServiceAreaAvailable: s.pickupServiceAreaAvailable, destination: s.destination, setPickup: s.setPickup, setDestination: s.setDestination, setRouteData: s.setRouteData, clearRoute: s.clearRoute, calculateVehicleFares: s.calculateVehicleFares, isFareCalculating: s.isFareCalculating })),
  );

  // No filtered vehicles needed - use all vehicle options
  const vehicles = vehicleOptions;

  // Keep the pickup pinned to the customer's live GPS position (the location
  // watcher emits a fix every ~4s / 10m) until a pickup is manually
  // selected. GPS pickup shows a fixed "Live location" label — the real
  // reverse-geocoded address is still stored on the pickup itself, only the
  // displayed text differs.
  useEffect(() => {
    if (!currentLocation) return;

    if (!isPickupManual) {
      // setPickup stores the currentLocation reference, so this only fires
      // when the watcher has actually produced a new fix.
      if (pickup !== currentLocation) {
        setPickup(currentLocation, false);
      }
      if (pickupQuery !== 'Live location') {
        setPickupQuery('Live location');
      }
    } else if (pickup && !pickupQuery) {
      // Manually-selected pickup with no query text — restore its address.
      const displayAddress = formatDisplayAddress(pickup.address);
      setPickupQuery(displayAddress || 'Fetching location...');
    }
  }, [currentLocation, pickup, pickupQuery, isPickupManual, setPickup]);

  // Hydrate the destination query when a destination was already set before
  // this screen mounted (e.g. picked on the Discover screen's "Where to?").
  useEffect(() => {
    if (destination && !destinationQuery) {
      setDestinationQuery(formatDisplayAddress(destination.address) || '');
    }
  }, [destination, destinationQuery]);

  // Fetch route when both pickup and destination are set. Routing goes
  // entirely through RouteEngine — the only file allowed to fetch/cache
  // Directions (src/navigation/NavigationEngine/RouteEngine.ts). The one
  // fetch result is published to two consumers: rideStore (unchanged —
  // still backs calculateVehicleFares()/the map polyline on CustomerHome)
  // and NavigationStore.setRoute() (new — the engine's own route data,
  // consumed by CameraController's PREVIEW auto-fit and by whatever HUD a
  // future pass mounts). Same "one fetch, two stores" pattern already used
  // by app/(driver)/trip.tsx bridging NavigationStore into driverStore.
  const pickupKey = locationKey(pickup);
  const destKey = locationKey(destination);

  useEffect(() => {
    if (pickup && destination) {
      const pickupLatLng: LatLng = { latitude: pickup.latitude, longitude: pickup.longitude };
      const destinationLatLng: LatLng = { latitude: destination.latitude, longitude: destination.longitude };

      // Only the response for the CURRENT pickup/destination may land (see
      // routeSelection.ts), so a slow earlier response can never overwrite
      // a newer selection (route state or camera fit). Checked against the
      // store, not this component's lifetime, so a response that arrives
      // after the card unmounts (matching started) still lands. The previous
      // route is dropped from the camera's input right away, so the interim
      // fit frames the new endpoints rather than the old route.
      const requestKey = routeSelectionKey(pickup, destination);
      const isCurrentRequest = () => {
        const { pickup: currentPickup, destination: currentDestination } = useRideStore.getState();
        return isCurrentRouteSelection(requestKey, currentPickup, currentDestination);
      };
      useNavigationStore.getState().setRoute(null);

      fetchRoute(pickup, destination)
        .then(route => {
          if (!isCurrentRequest()) return;
          if (route) {
            setRouteData(
              route.path,
              route.distanceText ?? '',
              route.durationText ?? '',
              route.distanceMeters,
              route.durationSeconds
            );
            useNavigationStore.getState().setRoute(route);
          }
        })
        .catch(err => {
          if (!isCurrentRequest()) return;
          console.error('Failed to get route:', err);
          clearRoute();
          useNavigationStore.getState().setRoute(null);
        });

      // Drives this device's local NavigationStore mode machine into
      // PREVIEW (Bible: "Customer selects pickup and destination ...
      // automatically fit"). Once already in PREVIEW/MATCHING, only the
      // coordinates are refreshed (e.g. a live-tracked pickup drifting) —
      // preview() itself is a one-time IDLE -> PREVIEW transition, calling
      // it again would be illegal (see NavigationModes.ts's transition
      // table), so a plain state patch is used instead of re-dispatching it.
      const mode = useNavigationStore.getState().mode;
      if (mode === NavigationMode.IDLE) {
        safeTransition(() => navigation.preview(pickupLatLng, destinationLatLng));
      } else if (mode === NavigationMode.PREVIEW || mode === NavigationMode.MATCHING) {
        useNavigationStore.setState({ pickup: pickupLatLng, destination: destinationLatLng });
      }
    } else {
      clearRoute();
      useNavigationStore.getState().setRoute(null);

      // Pickup or destination was cleared — back to "selecting locations"
      // (Bible: IDLE). Only unwinds from PREVIEW: MATCHING+ means a booking
      // is already in flight and is CustomerHome's responsibility, not
      // this sheet's (it unmounts once status leaves idle/planning anyway).
      if (useNavigationStore.getState().mode === NavigationMode.PREVIEW) {
        safeTransition(() => navigation.cancel());
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickupKey, destKey, setRouteData, clearRoute, navigation]);

  // Recalculate real per-vehicle fares/ETAs whenever both pickup and
  // destination are set, replacing the mock vehicleOptions values.
  // Keyed on the same rounded coordinates as the route fetch above, so
  // live-GPS drift does not re-run the Distance Matrix lookup on every fix.
  useEffect(() => {
    if (pickup && destination) {
      calculateVehicleFares();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickupKey, destKey, calculateVehicleFares]);

  // Handle address selection from quick destinations
  const handleSelectAddress = useCallback((address: SavedAddress) => {
    const location: Location = {
      latitude: address.latitude,
      longitude: address.longitude,
      address: address.address,
    };
    setDestination(location);
    setDestinationQuery(formatDisplayAddress(address.address));
  }, [setDestination]);

  // Handle pickup selection
  const handleSelectPickup = useCallback((location: Location) => {
    // "Your Location" in the search modal hands back the currentLocation
    // reference — that's the live GPS position, so keep it non-manual and
    // tracking instead of freezing it as a manual pickup.
    if (location === currentLocation) {
      setPickup(location, false);
      setPickupQuery('Live location');
      return;
    }
    setPickup(location, true);
    setPickupQuery(formatDisplayAddress(location.address) || '');
  }, [setPickup, currentLocation]);

  // Handle destination selection
  const handleSelectDestination = useCallback((location: Location) => {
    setDestination(location);
    setDestinationQuery(formatDisplayAddress(location.address) || '');
  }, [setDestination]);

  // Handle map picker open
  const handleOpenMapPicker = useCallback((mode: 'pickup' | 'destination') => {
    setMapPickerMode(mode);
    setShowMapPicker(true);
  }, []);

  // Handle map picker confirm
  const handleMapPickerConfirm = useCallback((location: Location) => {
    if (mapPickerMode === 'pickup') {
      setPickup(location, true);
      setPickupQuery(formatDisplayAddress(location.address) || '');
    } else {
      setDestination(location);
      setDestinationQuery(formatDisplayAddress(location.address) || '');
    }
    setShowMapPicker(false);
  }, [mapPickerMode, setPickup, setDestination]);

  // Handle map picker back — returns to the search modal it was opened from
  const handleMapPickerBack = useCallback(() => {
    setShowMapPicker(false);
    if (mapPickerMode === 'pickup') {
      setShowPickupSearchModal(true);
    } else {
      setShowDestinationSearchModal(true);
    }
  }, [mapPickerMode]);

  // Handle clear destination input
  const handleClearDestination = useCallback(() => {
    setDestination(null);
    setDestinationQuery('');
  }, [setDestination]);

  // Handle book ride
  const handleBookRide = useCallback(async () => {
    // Validate pickup
    const finalPickup = pickup || currentLocation;
    if (!finalPickup) {
      Alert.alert('Location Required', 'Please wait while we get your current location');
      return;
    }

    // Validate destination
    if (!destination) {
      Alert.alert('Destination Required', 'Please enter where you want to go');
      return;
    }

    // Set pickup if not already set
    if (!pickup) {
      setPickup(finalPickup);
    }

    // Optionally fetch directions for route preview (non-blocking)
    if (finalPickup && destination) {
      fetchRoute(finalPickup, destination)
        .catch(err => console.error('Failed to get directions:', err));
    }

    onRequestRide();
  }, [pickup, destination, currentLocation, setPickup, onRequestRide]);

  // Live-location pickup renders its label and pin icon in the same blue as
  // the map's user-location dot; a searched/manual pickup uses default colors.
  const isLivePickup = !!pickup && !isPickupManual;

  // Get selected vehicle info
  const selectedVehicleInfo = vehicleOptions.find((v) => v.id === selectedVehicle);
  const currentPayment = paymentMethods.find((p) => p.id === paymentMethod);

  // Handle option actions
  const handleScheduleRide = () => {
    setShowOptionsModal(false);
    setShowScheduleModal(true);
  };

  const handleBookForSomeone = () => {
    setShowOptionsModal(false);
    setShowBookForSomeoneModal(true);
  };

  const handleLeaveNote = () => {
    setShowOptionsModal(false);
    setShowInstructionsModal(true);
  };

  return (
    <View
      onLayout={cardLayout.onLayout}
      className="absolute bottom-0 left-0 right-0 bg-white rounded-t-5xl overflow-hidden"
      style={{
        // Fixed, not draggable (no handle bar): the height is the only
        // runtime value — see bookingCardLayout.ts.
        height: cardLayout.height,
        paddingBottom: insets.bottom,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: -4 },
        shadowOpacity: 0.15,
        shadowRadius: 12,
        elevation: 16,
      }}
    >
      <ScrollView
        className="px-5 pt-5 pb-0"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 1 }}
      >


        {/* Pickup Location input */}
        <Pressable
          onPress={() => setShowPickupSearchModal(true)}
          className="mt-2"
        >
          <View pointerEvents="none">
            <Input
              variant="search"
              placeholder={locationLoading ? "Getting your location..." : "Pickup location"}
              leftIcon="location"
              leftIconColor={isLivePickup ? USER_LOCATION_COLOR : undefined}
              value={pickupQuery}
              editable={false}
              style={isLivePickup ? { color: USER_LOCATION_COLOR } : undefined}
            />
            {locationLoading && (
              <View className="absolute right-4 top-3">
                <ActivityIndicator size="small" color="#FE5035" />
              </View>
            )}
          </View>

          {!!locationError && !locationLoading && (
            <Text className="text-error text-xs mt-1 ml-1">
              {locationError}
            </Text>
          )}

          {pickupServiceAreaAvailable === false && (
            <Text className="text-error text-xs mt-1 ml-1">
              Service not available at this pickup location
            </Text>
          )}
        </Pressable>

        <View className="h-px bg-gray-100 mx-1" />

        {/* Where to input */}
        <Pressable
          onPress={() => setShowDestinationSearchModal(true)}
          className="mt-3"
        >
          <View>
            <Input
              variant="search"
              placeholder="Where to?"
              leftIcon="search"
              value={destinationQuery}
              editable={false}
              pointerEvents="none"
              rightIcon={destinationQuery.length > 0 ? 'close-circle' : undefined}
              onRightIconPress={handleClearDestination}
            />
          </View>
        </Pressable>

        {/* Vehicle Carousel */}
        <View className="mt-3">
          <VehicleCarousel
            vehicles={vehicles}
            selectedVehicle={selectedVehicle}
            onSelectVehicle={(id) => setVehicle(id)}
          />
        </View>
      </ScrollView>

      {/* Book Button Row — pinned below the scrollable content (same card
          surface, no extra container) so Payment and Request stay visible
          at the card's fixed height. */}
      <View className="px-5 pt-3 pb-3 flex-row items-center gap-3">
        {/* Payment Icon */}
        <IconButton
          icon={currentPayment?.icon ?? 'cash-outline'}
          variant="outline"
          size="lg"
          onPress={() => setShowPaymentModal(true)}
        />

        {/* Book Button */}
        <View className="flex-1">
          <Button
            variant="accent"
            size="lg"
            fullWidth
            onPress={handleBookRide}
            rightIcon="arrow-forward"
            disabled={isFareCalculating || pickupServiceAreaAvailable === false}
          >
            {isFareCalculating
              ? 'Calculating...'
              : scheduledFor
                ? 'Schedule Ride'
                : `Book ${selectedVehicleInfo?.name || 'Ride'} • K${selectedVehicleInfo?.estimatedFare || '—'}`
            }
          </Button>
        </View>

        {/* Options Icon */}
        <IconButton
          icon="ellipsis-horizontal"
          variant="outline"
          size="lg"
          onPress={() => setShowOptionsModal(true)}
        />
      </View>

      {/* Payment Method Modal */}
      <Modal
        visible={showPaymentModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowPaymentModal(false)}
      >
        <View className="flex-1 justify-end bg-black/50">
          <SafeAreaView edges={['bottom']} className="bg-white rounded-t-5xl p-6">
            <Text className="text-primary font-bold text-xl mb-4">
              Payment Method
            </Text>

            {paymentMethods.map((method) => (
              <Pressable
                key={method.id}
                disabled={!method.available}
                onPress={() => {
                  setPaymentMethod(method.id);
                  setShowPaymentModal(false);
                }}
                className={`flex-row items-center p-4 rounded-3xl mb-2 ${paymentMethod === method.id ? 'bg-primary' : 'bg-gray-100'
                  } ${method.available ? '' : 'opacity-50'}`}
              >
                <Ionicons
                  name={method.icon}
                  size={24}
                  color={paymentMethod === method.id ? '#FFFFFF' : '#26344F'}
                />
                <Text className={`font-medium text-base ml-4 ${paymentMethod === method.id ? 'text-white' : 'text-primary'
                  }`}>
                  {method.label}
                </Text>
                {!method.available && (
                  <Text className="text-secondary text-sm ml-auto">Coming soon</Text>
                )}
                {paymentMethod === method.id && (
                  <Ionicons
                    name="checkmark-circle"
                    size={24}
                    color="#FFFFFF"
                    style={{ marginLeft: 'auto' }}
                  />
                )}
              </Pressable>
            ))}

            <Button
              variant="ghost"
              onPress={() => setShowPaymentModal(false)}
              className="mt-2"
            >
              Cancel
            </Button>
          </SafeAreaView>
        </View>
      </Modal>

      {/* Options Modal */}
      <Modal
        visible={showOptionsModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowOptionsModal(false)}
      >
        <View className="flex-1 justify-end bg-black/50">
          <SafeAreaView edges={['bottom']} className="bg-white rounded-t-5xl p-6">
            <Text className="text-primary font-bold text-xl mb-4">
              Ride Options
            </Text>

            {/* Schedule Ride */}
            <Pressable
              onPress={handleScheduleRide}
              className="flex-row items-center p-4 rounded-3xl mb-2 bg-gray-100"
            >
              <Ionicons name="time-outline" size={24} color="#26344F" />
              <View className="ml-4 flex-1">
                <Text className="text-primary font-medium text-base">
                  {scheduledFor ? 'Remove Schedule' : 'Schedule Ride'}
                </Text>
                <Text className="text-secondary text-sm">
                  {scheduledFor ? 'Book for now instead' : 'Book for later'}
                </Text>
              </View>
            </Pressable>

            {/* Book for Someone */}
            <Pressable
              onPress={handleBookForSomeone}
              className="flex-row items-center p-4 rounded-3xl mb-2 bg-gray-100"
            >
              <Ionicons name="person-add-outline" size={24} color="#26344F" />
              <View className="ml-4 flex-1">
                <Text className="text-primary font-medium text-base">
                  Book for Someone Else
                </Text>
                <Text className="text-secondary text-sm">
                  Add recipient details
                </Text>
              </View>
            </Pressable>

            {/* Leave Note */}
            <Pressable
              onPress={handleLeaveNote}
              className="flex-row items-center p-4 rounded-3xl mb-2 bg-gray-100"
            >
              <Ionicons name="chatbubble-outline" size={24} color="#26344F" />
              <View className="ml-4 flex-1">
                <Text className="text-primary font-medium text-base">
                  Leave Instructions
                </Text>
                <Text className="text-secondary text-sm">
                  Add notes for driver
                </Text>
              </View>
            </Pressable>

            <Button
              variant="ghost"
              onPress={() => setShowOptionsModal(false)}
              className="mt-2"
            >
              Cancel
            </Button>
          </SafeAreaView>
        </View>
      </Modal>

      {/* Pickup Search Modal */}
      <LocationSearchModal
        visible={showPickupSearchModal}
        title="Pickup Location"
        initialQuery={pickupQuery}
        userLocation={currentLocation || undefined}
        onSelectLocation={handleSelectPickup}
        onOpenMapPicker={() => {
          setShowPickupSearchModal(false);
          handleOpenMapPicker('pickup');
        }}
        onClose={() => setShowPickupSearchModal(false)}
      />

      {/* Destination Search Modal */}
      <LocationSearchModal
        visible={showDestinationSearchModal}
        title="Where to?"
        initialQuery={destinationQuery}
        userLocation={currentLocation || undefined}
        onSelectLocation={handleSelectDestination}
        onOpenMapPicker={() => {
          setShowDestinationSearchModal(false);
          handleOpenMapPicker('destination');
        }}
        onClose={() => setShowDestinationSearchModal(false)}
      />

      {/* Map Picker Modal */}
      <MapPickerModal
        visible={showMapPicker}
        initialLocation={mapPickerMode === 'pickup' ? (pickup || currentLocation || undefined) : (destination || currentLocation || undefined)}
        title={mapPickerMode === 'pickup' ? 'Select Pickup Location' : 'Select Destination'}
        onConfirm={handleMapPickerConfirm}
        onClose={handleMapPickerBack}
      />

      {/* Schedule Ride Modal */}
      <ScheduleRideModal
        visible={showScheduleModal}
        onClose={() => setShowScheduleModal(false)}
        onConfirm={setScheduledFor}
        initialDate={scheduledFor}
      />

      {/* Book For Someone Modal */}
      <BookForSomeoneModal
        visible={showBookForSomeoneModal}
        onClose={() => setShowBookForSomeoneModal(false)}
        onConfirm={setBookingFor}
        initialValue={bookingFor}
      />

      {/* Instructions Modal */}
      <InstructionsModal
        visible={showInstructionsModal}
        onClose={() => setShowInstructionsModal(false)}
        onConfirm={setDriverInstructions}
        initialValue={driverInstructions}
      />
    </View>
  );
}

