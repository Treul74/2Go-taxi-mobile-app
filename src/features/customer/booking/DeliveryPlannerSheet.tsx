import { useShallow } from 'zustand/react/shallow';
import { Button, Chip, IconButton } from '@/components/ui';
import { colors } from '@/constants/theme';
import { useCurrentLocation } from '@/hooks/useCurrentLocation';
import { formatDisplayAddress } from '@/lib';
import { useNavigation } from '@/navigation/NavigationEngine/hooks/useNavigation';
import { NavigationMode } from '@/navigation/NavigationEngine/NavigationModes';
import { useNavigationStore } from '@/navigation/NavigationEngine/NavigationStore';
import { fetchRoute } from '@/navigation/NavigationEngine/RouteEngine';
import { safeTransition } from '@/navigation/NavigationEngine/safeTransition';
import type { LatLng } from '@/navigation/NavigationEngine/types';
import { useDeliveryStore, useRideStore } from '@/state';
import { buildFareRouteKey } from '@/state/rideStore';
import type { Location, PaymentMethod } from '@/types';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Image, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { LocationSearchModal } from './LocationSearchModal';
import { MapPickerModal } from './MapPickerModal';
import { isCurrentRouteSelection, locationKey, routeSelectionKey } from './routeSelection';
import { useBookingCardLayout } from './useBookingCardLayout';

// Reuses the same onboarding illustrations shown on WelcomeScreen (Motorbike /
// "Send It Your Way") instead of sourcing new artwork.
const expressImage = require('@/assets/images/Asset 2 Bike.webp');
const expressCargoImage = require('@/assets/images/Asset 3 Truck.webp');

// Same payment config as RidePlannerSheet (only cash is settleable today —
// see that file's identical comment). Duplicated rather than shared because
// it isn't exported from there and this sheet must not import/modify the
// protected Taxi flow file.
const paymentMethods: { id: PaymentMethod; label: string; icon: keyof typeof Ionicons.glyphMap; available: boolean }[] = [
  { id: 'cash', label: 'Cash', icon: 'cash-outline', available: true },
  { id: 'mobile_money', label: 'Mobile Money', icon: 'phone-portrait-outline', available: false },
  { id: 'card', label: 'Card', icon: 'card-outline', available: false },
];

const sectionTabs = [
  { key: 'navigator', label: 'Navigator' },
  { key: 'taxi', label: 'Taxi' },
  { key: 'delivery', label: 'Delivery and Cargo' },
];

/**
 * Bottom panel for the "Send a package" screen (rideStore mode === 'delivery').
 * Mirrors RidePlannerSheet's pickup/destination/route wiring so the map,
 * live location and Navigation Engine PREVIEW behavior keep working exactly
 * as they do for Taxi — only the service picker and action bar differ.
 */
export function DeliveryPlannerSheet() {
  const insets = useSafeAreaInsets();

  const { location: currentLocation, loading: locationLoading, error: locationError } = useCurrentLocation();

  // Navigation Engine — same PREVIEW wiring RidePlannerSheet drives for Taxi.
  const navigation = useNavigation();

  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [showPickupSearchModal, setShowPickupSearchModal] = useState(false);
  const [showDestinationSearchModal, setShowDestinationSearchModal] = useState(false);
  const [mapPickerMode, setMapPickerMode] = useState<'pickup' | 'destination'>('pickup');

  const [destinationQuery, setDestinationQuery] = useState('');
  const [pickupQuery, setPickupQuery] = useState('');

  // One stable height, fixed at the bottom — never driven by map gestures or
  // by async content; overflow scrolls inside. Its measured height is
  // reported to CameraController so the route fit stays above the card.
  const cardLayout = useBookingCardLayout();

  const {
    vehicleOptions,
    pickup,
    isPickupManual,
    pickupServiceAreaAvailable,
    destination,
    routeDuration,
    setPickup,
    setDestination,
    setRouteData,
    clearRoute,
    calculateVehicleFares,
    isFareCalculating,
    fareEstimateRouteKey,
    setMode,
  } = useRideStore(
    useShallow((s) => ({
      vehicleOptions: s.vehicleOptions,
      pickup: s.pickup,
      isPickupManual: s.isPickupManual,
      pickupServiceAreaAvailable: s.pickupServiceAreaAvailable,
      destination: s.destination,
      routeDuration: s.routeDuration,
      setPickup: s.setPickup,
      setDestination: s.setDestination,
      setRouteData: s.setRouteData,
      clearRoute: s.clearRoute,
      calculateVehicleFares: s.calculateVehicleFares,
      isFareCalculating: s.isFareCalculating,
      fareEstimateRouteKey: s.fareEstimateRouteKey,
      setMode: s.setMode,
    })),
  );

  // Delivery's own selected service and payment method -- isolated from
  // rideStore's selectedVehicle/paymentMethod (Taxi's fields) in
  // deliveryStore, so switching services never reads or overwrites the
  // other service's choice (audit 50 §10, audit 51 Phase 2).
  const {
    selectedOption: selectedVehicle,
    setSelectedOption: setVehicle,
    paymentMethod,
    setPaymentMethod,
  } = useDeliveryStore(
    useShallow((s) => ({
      selectedOption: s.selectedOption,
      setSelectedOption: s.setSelectedOption,
      paymentMethod: s.paymentMethod,
      setPaymentMethod: s.setPaymentMethod,
    })),
  );

  // Delivery service classes, read from the same admin-configured
  // vehicle_classes_public data Taxi uses (fetchVehicleOptions is already
  // called once by CustomerHome). Express Cargo only renders real pricing
  // once an admin adds a truck/tricycle class — no fabricated price in the
  // meantime (AGENTS.md: no new pricing rules, no mock fares).
  const expressVehicle = vehicleOptions.find((v) => v.id === 'bike');
  const cargoVehicle = vehicleOptions.find((v) => v.id === 'truck' || v.id === 'tricycle');
  const isCargoSelected = selectedVehicle === 'truck' || selectedVehicle === 'tricycle';

  // Whether vehicleOptions[].estimatedFare/eta actually belong to the
  // pickup/destination on screen right now -- the same check
  // useExpressDeliveryEstimate() uses (see expressDelivery.ts and
  // audit_reports/114). fareEstimateRouteKey is stamped by
  // calculateVehicleFares() only on a successful, non-superseded
  // completion for this exact route, so this is true the instant
  // pickup/destination changes (even before isFareCalculating flips),
  // not just while a fetch is in flight. Both tiles below fall back to
  // their existing '-'/'Coming soon' placeholder whenever this is false,
  // instead of showing a stale or floor-only (pre-route) number.
  const currentRouteKey = buildFareRouteKey(pickup, destination);
  const hasCurrentRouteEstimate =
    currentRouteKey !== null && currentRouteKey === fareEstimateRouteKey && !isFareCalculating;
  const expressFareReady =
    hasCurrentRouteEstimate && !!expressVehicle && expressVehicle.eta > 0 &&
    Number.isFinite(expressVehicle.estimatedFare) && expressVehicle.estimatedFare > 0;
  const cargoFareReady =
    hasCurrentRouteEstimate && !!cargoVehicle && cargoVehicle.eta > 0 &&
    Number.isFinite(cargoVehicle.estimatedFare) && cargoVehicle.estimatedFare > 0;

  // deliveryStore.selectedOption already defaults to 'bike' (Express); this
  // is just a defensive guard against an unexpected value, without
  // overriding a choice already made inside this sheet (e.g. returning from
  // background).
  useEffect(() => {
    if (selectedVehicle !== 'bike' && selectedVehicle !== 'truck' && selectedVehicle !== 'tricycle') {
      setVehicle('bike');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Pickup/destination/route wiring, identical to RidePlannerSheet -----
  // Kept in sync with the live GPS pickup until a pickup is manually chosen.
  useEffect(() => {
    if (!currentLocation) return;

    if (!isPickupManual) {
      if (pickup !== currentLocation) {
        setPickup(currentLocation, false);
      }
      if (pickupQuery !== 'Live location') {
        setPickupQuery('Live location');
      }
    } else if (pickup && !pickupQuery) {
      const displayAddress = formatDisplayAddress(pickup.address);
      setPickupQuery(displayAddress || 'Fetching location...');
    }
  }, [currentLocation, pickup, pickupQuery, isPickupManual, setPickup]);

  useEffect(() => {
    if (destination && !destinationQuery) {
      setDestinationQuery(formatDisplayAddress(destination.address) || '');
    }
  }, [destination, destinationQuery]);

  const pickupKey = locationKey(pickup);
  const destKey = locationKey(destination);

  useEffect(() => {
    if (pickup && destination) {
      const pickupLatLng: LatLng = { latitude: pickup.latitude, longitude: pickup.longitude };
      const destinationLatLng: LatLng = { latitude: destination.latitude, longitude: destination.longitude };

      // Only the response for the CURRENT pickup/destination may land — same
      // guard as RidePlannerSheet (see routeSelection.ts).
      const requestKey = routeSelectionKey(pickup, destination);
      const isCurrentRequest = () => {
        const { pickup: currentPickup, destination: currentDestination } = useRideStore.getState();
        return isCurrentRouteSelection(requestKey, currentPickup, currentDestination);
      };
      useNavigationStore.getState().setRoute(null);

      fetchRoute(pickup, destination)
        .then((route) => {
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
        .catch((err) => {
          if (!isCurrentRequest()) return;
          console.error('Failed to get route:', err);
          clearRoute();
          useNavigationStore.getState().setRoute(null);
        });

      const mode = useNavigationStore.getState().mode;
      if (mode === NavigationMode.IDLE) {
        safeTransition(() => navigation.preview(pickupLatLng, destinationLatLng));
      } else if (mode === NavigationMode.PREVIEW || mode === NavigationMode.MATCHING) {
        useNavigationStore.setState({ pickup: pickupLatLng, destination: destinationLatLng });
      }
    } else {
      clearRoute();
      useNavigationStore.getState().setRoute(null);

      if (useNavigationStore.getState().mode === NavigationMode.PREVIEW) {
        safeTransition(() => navigation.cancel());
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickupKey, destKey, setRouteData, clearRoute, navigation]);

  // Keyed on the same rounded coordinates as the route fetch above, so
  // live-GPS drift does not re-run the Distance Matrix lookup on every fix.
  useEffect(() => {
    if (pickup && destination) {
      calculateVehicleFares();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickupKey, destKey, calculateVehicleFares]);

  const handleSelectPickup = useCallback((location: Location) => {
    if (location === currentLocation) {
      setPickup(location, false);
      setPickupQuery('Live location');
      return;
    }
    setPickup(location, true);
    setPickupQuery(formatDisplayAddress(location.address) || '');
  }, [setPickup, currentLocation]);

  const handleSelectDestination = useCallback((location: Location) => {
    setDestination(location);
    setDestinationQuery(formatDisplayAddress(location.address) || '');
  }, [setDestination]);

  const handleOpenMapPicker = useCallback((mode: 'pickup' | 'destination') => {
    setMapPickerMode(mode);
    setShowMapPicker(true);
  }, []);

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

  const handleMapPickerBack = useCallback(() => {
    setShowMapPicker(false);
    if (mapPickerMode === 'pickup') {
      setShowPickupSearchModal(true);
    } else {
      setShowDestinationSearchModal(true);
    }
  }, [mapPickerMode]);

  // --- Section tabs (Navigator | Taxi | Delivery and Cargo) ---------------
  const handleSelectTab = useCallback((key: string) => {
    if (key === 'navigator') {
      Alert.alert('Coming Soon', "Turn-by-turn navigator mode isn't available yet — check back soon.");
      return;
    }
    if (key === 'taxi') {
      // selectedVehicle/setVehicle above are deliveryStore's own fields, not
      // rideStore's -- leaving Delivery never touches rideStore.selectedVehicle,
      // so the passenger's Taxi vehicle choice is restored exactly as they
      // left it instead of being forced back to Economy (audit 51 Phase 2B).
      setMode('taxi');
    }
  }, [setMode]);

  // --- Stops (not implemented yet — no multi-stop support in rideStore) ---
  const handleStopsPress = useCallback(() => {
    Alert.alert('Coming Soon', 'Adding extra stops to a delivery isn\'t available yet.');
  }, []);

  // --- Bottom action bar ---------------------------------------------------
  const handleGoToOrderForm = useCallback(() => {
    const finalPickup = pickup || currentLocation;
    if (!finalPickup) {
      Alert.alert('Location Required', 'Please wait while we get your current location');
      return;
    }
    if (!destination) {
      Alert.alert('Destination Required', 'Please enter where you want to send the package');
      return;
    }
    // Currently only the Express (bike) order form exists; Express Cargo
    // still has no vehicle class configured (see the cargoVehicle comment
    // above), so routing anywhere for it would be a dead end.
    if (isCargoSelected) {
      Alert.alert('Coming Soon', "Express Cargo's order form isn't available yet — check back soon.");
      return;
    }
    router.push('/(customer)/delivery/express');
  }, [pickup, destination, currentLocation, isCargoSelected]);

  const handleSettingsPress = useCallback(() => {
    Alert.alert('Coming Soon', 'Delivery settings are coming soon.');
  }, []);

  const currentPayment = paymentMethods.find((p) => p.id === paymentMethod);
  const orderFormDisabled = isFareCalculating || pickupServiceAreaAvailable === false;
  const pickupDisplayText = pickupQuery || (locationLoading ? 'Getting your location...' : 'Pickup location');
  const destinationDisplayText = destinationQuery || 'Drop-off address';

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
        contentContainerStyle={{ paddingBottom: 4 }}
      >
        <Text className="text-primary font-extrabold text-xl uppercase tracking-tight mb-2">
          Send a package
        </Text>

        {/* Pickup row */}
        <Pressable onPress={() => setShowPickupSearchModal(true)} className="flex-row items-center">
          <View className="w-11 h-11 rounded-2xl bg-primary items-center justify-center">
            <Ionicons name="cube" size={20} color="#FFFFFF" />
          </View>
          <Text className="flex-1 ml-3 text-primary text-base" numberOfLines={1}>
            {pickupDisplayText}
          </Text>
          {locationLoading && <ActivityIndicator size="small" color={colors.accent} />}
        </Pressable>

        {!!locationError && !locationLoading && (
          <Text className="text-error text-xs mt-1 ml-14">{locationError}</Text>
        )}
        {pickupServiceAreaAvailable === false && (
          <Text className="text-error text-xs mt-1 ml-14">Service not available at this pickup location</Text>
        )}

        <View className="h-px bg-gray-100 mt-2" />

        {/* Drop-off row + Stops control */}
        <View className="flex-row items-center mt-2">
          <Pressable onPress={() => setShowDestinationSearchModal(true)} className="flex-1 flex-row items-center">
            <View className="w-11 h-11 items-center justify-center">
              <Ionicons name="flag" size={20} color={colors.secondary} />
            </View>
            <Text className="flex-1 ml-1 text-primary text-base" numberOfLines={1}>
              {destinationDisplayText}
              {routeDuration ? <Text className="text-secondary text-sm"> • {routeDuration}</Text> : null}
            </Text>
          </Pressable>

          <Chip label="Stops" icon="add" onPress={handleStopsPress} />
        </View>

        {/* Section tabs: Navigator | Taxi | Delivery and Cargo */}
        <View className="flex-row items-center gap-1 mt-3">
          {sectionTabs.map((tab) => {
            const selected = tab.key === 'delivery';
            return (
              <Pressable
                key={tab.key}
                onPress={() => handleSelectTab(tab.key)}
                className={`px-3 py-1.5 rounded-full ${selected ? 'bg-gray-100' : ''}`}
              >
                <Text className={`text-sm ${selected ? 'text-primary font-bold' : 'text-secondary font-medium'}`}>
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Delivery service choices */}
        <View className="flex-row gap-3 mt-3">
          <Pressable
            onPress={() => setVehicle('bike')}
            className={`rounded-2xl p-2 ${selectedVehicle === 'bike' ? 'bg-gray-100' : ''}`}
          >
            <View className="relative">
              <Image source={expressImage} style={{ width: 68, height: 50 }} resizeMode="contain" />
              <View className="absolute -bottom-1 left-0 bg-accent rounded-md px-1.5 py-0.5">
                <Text className="text-white text-[10px] font-bold">
                  {expressFareReady ? `${expressVehicle!.eta} min` : '—'}
                </Text>
              </View>
            </View>
            <Text className="text-primary font-bold text-sm mt-2">Express</Text>
            <Text className="text-accent font-bold text-sm">
              {expressFareReady ? `from K${expressVehicle!.estimatedFare}` : '—'}
            </Text>
          </Pressable>

          <Pressable
            onPress={() => cargoVehicle && setVehicle(cargoVehicle.id)}
            disabled={!cargoVehicle}
            className={`rounded-2xl p-2 ${isCargoSelected ? 'bg-gray-100' : ''} ${!cargoVehicle ? 'opacity-50' : ''}`}
          >
            <Image source={expressCargoImage} style={{ width: 68, height: 50 }} resizeMode="contain" />
            <Text className="text-secondary text-xs mt-1">
              {cargoFareReady ? `${cargoVehicle!.eta} min` : 'Tricycle/Truck'}
            </Text>
            <Text className="text-primary font-bold text-sm">Express Cargo</Text>
            <Text className={`font-bold text-sm ${cargoFareReady ? 'text-accent' : 'text-secondary'}`}>
              {cargoFareReady ? `from K${cargoVehicle!.estimatedFare}` : 'Coming soon'}
            </Text>
          </Pressable>
        </View>
      </ScrollView>

      {/* Bottom action bar — pinned below the scrollable content (same card
          surface, no extra container) so Payment and the order action stay
          visible at the card's fixed height. */}
      <View className="px-5 pt-3 pb-3 flex-row items-center gap-3">
        <IconButton
          icon={currentPayment?.icon ?? 'cash-outline'}
          variant="outline"
          size="md"
          onPress={() => setShowPaymentModal(true)}
        />

        <View className="flex-1">
          <Button
            variant="accent"
            size="md"
            fullWidth
            onPress={handleGoToOrderForm}
            rightIcon="arrow-forward"
            disabled={orderFormDisabled}
          >
            {isFareCalculating ? 'Calculating...' : 'Go to order form'}
          </Button>
        </View>

        <IconButton icon="options-outline" variant="outline" size="md" onPress={handleSettingsPress} />
      </View>

      {/* Payment Method Modal — same options as Taxi's RidePlannerSheet */}
      <Modal visible={showPaymentModal} transparent animationType="slide" onRequestClose={() => setShowPaymentModal(false)}>
        <View className="flex-1 justify-end bg-black/50">
          <SafeAreaView edges={['bottom']} className="bg-white rounded-t-5xl p-6">
            <Text className="text-primary font-bold text-xl mb-4">Payment Method</Text>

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
                  color={paymentMethod === method.id ? '#FFFFFF' : colors.primary}
                />
                <Text className={`font-medium text-base ml-4 ${paymentMethod === method.id ? 'text-white' : 'text-primary'}`}>
                  {method.label}
                </Text>
                {!method.available && <Text className="text-secondary text-sm ml-auto">Coming soon</Text>}
                {paymentMethod === method.id && (
                  <Ionicons name="checkmark-circle" size={24} color="#FFFFFF" style={{ marginLeft: 'auto' }} />
                )}
              </Pressable>
            ))}

            <Pressable onPress={() => setShowPaymentModal(false)} className="mt-2 items-center py-3">
              <Text className="text-primary font-semibold text-base">Cancel</Text>
            </Pressable>
          </SafeAreaView>
        </View>
      </Modal>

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

      <LocationSearchModal
        visible={showDestinationSearchModal}
        title="Drop-off address"
        initialQuery={destinationQuery}
        userLocation={currentLocation || undefined}
        onSelectLocation={handleSelectDestination}
        onOpenMapPicker={() => {
          setShowDestinationSearchModal(false);
          handleOpenMapPicker('destination');
        }}
        onClose={() => setShowDestinationSearchModal(false)}
      />

      <MapPickerModal
        visible={showMapPicker}
        initialLocation={mapPickerMode === 'pickup' ? (pickup || currentLocation || undefined) : (destination || currentLocation || undefined)}
        title={mapPickerMode === 'pickup' ? 'Select Pickup Location' : 'Select Drop-off Location'}
        onConfirm={handleMapPickerConfirm}
        onClose={handleMapPickerBack}
      />
    </View>
  );
}
