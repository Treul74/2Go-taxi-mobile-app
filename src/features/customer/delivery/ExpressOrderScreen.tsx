import { useShallow } from 'zustand/react/shallow';
import { Button, Card, Pill } from '@/components/ui';
import { colors } from '@/constants/theme';
import { useCurrentLocation } from '@/hooks/useCurrentLocation';
import { formatDisplayAddress, formatShortAddress } from '@/lib';
import { useDeliveryStore, useRideStore } from '@/state';
import type { Location } from '@/types';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import React, { useCallback, useState } from 'react';
import { Alert, Image, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { InstructionsModal } from '../booking/InstructionsModal';
import { LocationSearchModal } from '../booking/LocationSearchModal';
import { MapPickerModal } from '../booking/MapPickerModal';
import { CourierSelectionModal } from './CourierSelectionModal';
import { SCHEDULE_OPTIONS, useExpressDeliveryEstimate } from './expressDelivery';
import { paymentMethodIcon, PaymentMethodModal } from './PaymentMethodModal';

// Reuses the existing onboarding vehicle render (also used on WelcomeScreen)
// instead of sourcing new artwork. It's the only existing asset whose style
// (white vehicle, pale studio backdrop) resembles the reference's wide
// package-and-vehicle illustration; cropped wide via resizeMode="cover" below
// since the source file itself is a tall portrait photo.
const expressImage = require('@/assets/images/Asset 1 Car.webp');

/**
 * Express delivery order form (rideStore mode === 'delivery', vehicle 'bike').
 * Reads pickup/destination/route data already set on the Send a Package
 * screen (DeliveryPlannerSheet). Either location can also be changed right
 * here — "Where from"/"Where to" open the same LocationSearchModal +
 * MapPickerModal DeliveryPlannerSheet itself uses, and write the same
 * rideStore.pickup/destination that screen owns, so its own route-fetch/
 * fare-recalculation effects (it stays mounted underneath this pushed
 * screen) pick the change up automatically — no second route/fare pipeline.
 */
export function ExpressOrderScreen() {
  const insets = useSafeAreaInsets();

  // Delivery's own payment method and courier note -- isolated from
  // rideStore's paymentMethod/driverInstructions (Taxi's fields). See
  // audit_reports/50 and 51.
  const {
    paymentMethod,
    setPaymentMethod,
    courierNote: driverInstructions,
    setCourierNote: setDriverInstructions,
    setSchedule,
    setCourierOption,
  } = useDeliveryStore(
    useShallow((s) => ({
      paymentMethod: s.paymentMethod,
      setPaymentMethod: s.setPaymentMethod,
      courierNote: s.courierNote,
      setCourierNote: s.setCourierNote,
      setSchedule: s.setSchedule,
      setCourierOption: s.setCourierOption,
    })),
  );

  const [showCourierModal, setShowCourierModal] = useState(false);
  const [showInstructionsModal, setShowInstructionsModal] = useState(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);

  // Pickup/destination edit modals — same LocationSearchModal + MapPickerModal
  // DeliveryPlannerSheet itself uses. rideStore's setPickup/setDestination
  // (below) is the one source of truth for both locations; DeliveryPlannerSheet
  // stays mounted underneath this pushed screen and already recalculates the
  // route/fare whenever those change, so this screen doesn't need a second
  // route-fetch/fare pipeline.
  const [showPickupSearchModal, setShowPickupSearchModal] = useState(false);
  const [showDestinationSearchModal, setShowDestinationSearchModal] = useState(false);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [mapPickerMode, setMapPickerMode] = useState<'pickup' | 'destination'>('pickup');

  const { location: currentLocation } = useCurrentLocation();
  const { setPickup, setDestination } = useRideStore(
    useShallow((s) => ({ setPickup: s.setPickup, setDestination: s.setDestination })),
  );

  const {
    pickup,
    destination,
    schedule,
    courier,
    selectedOption,
    courierOption,
    pickupEtaMinutes,
    deliveryByLabel,
    liveAsapFare,
    displayPrice,
  } = useExpressDeliveryEstimate();
  const courierLabel = courierOption.label;

  const pickupLabel = pickup ? (formatShortAddress(pickup.address) || 'Pickup location') : 'Pickup location';
  const destinationLabel = destination ? (formatShortAddress(destination.address) || 'Drop-off location') : 'Drop-off location';
  const pickupInitialQuery = pickup ? formatDisplayAddress(pickup.address) : '';
  const destinationInitialQuery = destination ? formatDisplayAddress(destination.address) : '';

  const handleAddAddress = useCallback(() => {
    Alert.alert('Coming Soon', "Adding extra drop-off stops isn't available yet.");
  }, []);

  const handleViewRoute = useCallback(() => {
    router.back();
  }, []);

  // Mirrors DeliveryPlannerSheet.handleSelectPickup: a result that's
  // literally the same object as currentLocation means the passenger tapped
  // "use current location" in the search modal, so it's kept non-manual
  // (isManual=false) and stays pinned to live GPS; any other result is a
  // manual pick.
  const handleSelectPickup = useCallback((location: Location) => {
    setPickup(location, location !== currentLocation);
  }, [setPickup, currentLocation]);

  const handleSelectDestination = useCallback((location: Location) => {
    setDestination(location);
  }, [setDestination]);

  const handleOpenMapPicker = useCallback((mode: 'pickup' | 'destination') => {
    setMapPickerMode(mode);
    setShowMapPicker(true);
  }, []);

  const handleMapPickerConfirm = useCallback((location: Location) => {
    if (mapPickerMode === 'pickup') {
      setPickup(location, true);
    } else {
      setDestination(location);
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

  const handleEnterDetails = useCallback(() => {
    if (!pickup || !destination) {
      Alert.alert('Location Required', 'Please set your pickup and drop-off locations first.');
      router.back();
      return;
    }
    router.push('/(customer)/delivery/recipient-details');
  }, [pickup, destination]);

  const currentPaymentIcon = paymentMethodIcon(paymentMethod);

  return (
    <SafeAreaView className="flex-1 bg-white" edges={['top']}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
      >
        {/* Header */}
        <View className="flex-row items-center justify-between px-5 pt-3">
          <View className="flex-row items-center">
            <View className="w-11 h-11 rounded-2xl bg-accent items-center justify-center">
              <Ionicons name="cube" size={20} color="#FFFFFF" />
            </View>
            <Text className="text-primary font-extrabold text-2xl ml-3">Express</Text>
          </View>
          <Pressable
            onPress={() => router.back()}
            className="w-9 h-9 rounded-full bg-gray-100 items-center justify-center"
          >
            <Ionicons name="close" size={20} color={colors.primary} />
          </Pressable>
        </View>

        {/* Pickup / drop-off summary — each row opens the same location
            search/selection modal used on the Send a Package screen, so the
            passenger can change either location right here instead of only
            by going back. variant="outlined" per AGENTS.md's flat-surface
            rule (border, no shadow) instead of the default elevated Card look. */}
        <Card className="mx-5 mt-3" padding="none" variant="outlined">
          <Pressable
            onPress={() => setShowPickupSearchModal(true)}
            className="flex-row items-center px-4 py-3"
          >
            <View className="w-10 h-10 rounded-2xl bg-gray-100 items-center justify-center">
              <Ionicons name="cube-outline" size={18} color={colors.primary} />
            </View>
            <View className="flex-1 ml-3">
              <Text className="text-secondary text-xs">Where from</Text>
              <Text className="text-primary font-semibold text-base" numberOfLines={1}>{pickupLabel}</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
          </Pressable>

          <View className="h-px bg-gray-100 mx-4" />

          <Pressable
            onPress={() => setShowDestinationSearchModal(true)}
            className="flex-row items-center px-4 py-3"
          >
            <View className="w-10 h-10 rounded-2xl bg-gray-100 items-center justify-center">
              <Ionicons name="flag-outline" size={18} color={colors.primary} />
            </View>
            <View className="flex-1 ml-3">
              <Text className="text-secondary text-xs">Where to</Text>
              <Text className="text-primary font-semibold text-base" numberOfLines={1}>{destinationLabel}</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
          </Pressable>

          <View className="flex-row gap-2 px-4 py-3">
            <Pill label="Address" icon="add" variant="outline" onPress={handleAddAddress} />
            <Pill label="Route" icon="map-outline" variant="outline" onPress={handleViewRoute} />
          </View>
        </Card>

        {/* Package info. A single flat gray surface (not a shadowed Card) —
            the illustration is cropped wide via resizeMode="cover" to match
            the reference's proportions instead of the tall portrait photo
            used before. */}
        <View className="mx-5 mt-3 bg-gray-100 rounded-3xl p-4 items-center">
          <Image
            source={expressImage}
            style={{ width: '100%', height: 130, borderRadius: 20 }}
            resizeMode="cover"
          />
          <Text className="text-primary font-bold text-sm mt-2">Maximum 10 kg</Text>
          <Text className="text-secondary text-xs mt-1 text-center">
            Delivered by nearby on-foot, driver, or moto couriers
          </Text>
        </View>

        {/* Delivery schedule — one unified surface with three continuous rows
            separated by dividers, not a card per row (AGENTS.md flat-surface
            rule). */}
        <Card className="mx-5 mt-3" padding="none" variant="outlined">
          {SCHEDULE_OPTIONS.map((opt, index) => {
            const selected = schedule === opt.key;
            // Only the 'asap' row has a live, route-based fare to show
            // (see useExpressDeliveryEstimate's liveAsapFare) -- it swaps
            // in regardless of which tier is currently selected, since it
            // reflects the vehicle/route, not the selection. '30min'/'2hr'
            // always keep their own static placeholder (opt.price)
            // unchanged, per the existing "Coming soon" restriction.
            const rowPrice = opt.key === 'asap' ? (liveAsapFare ?? opt.price) : opt.price;
            return (
              <Pressable
                key={opt.key}
                onPress={() => setSchedule(opt.key)}
                className={`flex-row items-center justify-between px-4 py-3 ${index > 0 ? 'border-t border-gray-100' : ''}`}
              >
                <View className="flex-row items-center gap-1.5">
                  <Text className="text-primary text-base">{opt.label}</Text>
                  {opt.info && (
                    <Pressable onPress={() => Alert.alert(opt.label, opt.info)} hitSlop={8}>
                      <Ionicons name="information-circle-outline" size={16} color={colors.secondary} />
                    </Pressable>
                  )}
                </View>
                <View className="flex-row items-center gap-3">
                  <Text className="text-primary font-bold text-base">from K{rowPrice}</Text>
                  <View className={`w-6 h-6 rounded-full items-center justify-center ${selected ? 'bg-accent' : 'bg-gray-100'}`}>
                    {selected && <Ionicons name="checkmark" size={14} color="#FFFFFF" />}
                  </View>
                </View>
              </Pressable>
            );
          })}
        </Card>

        {/* Courier selection */}
        <Pressable onPress={() => setShowCourierModal(true)} className="mx-5 mt-3">
          <Card padding="md" variant="outlined" className="flex-row items-center justify-between">
            <Text className="text-primary font-bold text-base">
              Courier <Text className="text-secondary font-normal">• {courierLabel}</Text>
            </Text>
            <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
          </Card>
        </Pressable>

        {/* Options + pickup/delivery estimate + payment + Enter details,
            grouped into one flat surface (AGENTS.md flat-surface rule) with
            the same mt-3 rhythm as every other section above, instead of a
            separately-pinned, heavily-shadowed footer. */}
        <View className="mx-5 mt-3 bg-white border border-gray-200 rounded-3xl">
          <Pressable
            onPress={() => setShowInstructionsModal(true)}
            className="flex-row items-center justify-between px-5 pt-4 pb-3"
          >
            <Text className="text-primary font-bold text-base">Options</Text>
            <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
          </Pressable>

          <View className="flex-row items-center justify-between px-5 py-3">
            <View>
              <Text className="text-primary font-semibold text-base">
                {pickupEtaMinutes !== null ? `Pickup in ${pickupEtaMinutes + selectedOption.etaAddedMinutes} min` : 'Pickup time unavailable'}
              </Text>
              {deliveryByLabel && (
                <Text className="text-secondary text-xs mt-0.5">Delivery by {deliveryByLabel}</Text>
              )}
            </View>
            <Text className="text-primary font-extrabold text-xl">from K{displayPrice}</Text>
          </View>

          <View className="flex-row items-center gap-3 px-5 pb-4 pt-1">
            <Pressable
              onPress={() => setShowPaymentModal(true)}
              className="w-14 h-14 rounded-full bg-gray-100 items-center justify-center"
            >
              <Ionicons name={currentPaymentIcon} size={22} color={colors.primary} />
            </Pressable>

            <View className="flex-1">
              <Button variant="accent" size="lg" fullWidth onPress={handleEnterDetails} rightIcon="arrow-forward">
                Enter details
              </Button>
            </View>
          </View>
        </View>
      </ScrollView>

      <CourierSelectionModal
        visible={showCourierModal}
        onClose={() => setShowCourierModal(false)}
        courier={courier}
        onSelect={setCourierOption}
      />

      <PaymentMethodModal
        visible={showPaymentModal}
        onClose={() => setShowPaymentModal(false)}
        paymentMethod={paymentMethod}
        onSelect={setPaymentMethod}
      />

      <InstructionsModal
        visible={showInstructionsModal}
        onClose={() => setShowInstructionsModal(false)}
        onConfirm={setDriverInstructions}
        initialValue={driverInstructions}
      />

      <LocationSearchModal
        visible={showPickupSearchModal}
        title="Pickup Location"
        initialQuery={pickupInitialQuery}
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
        initialQuery={destinationInitialQuery}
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
    </SafeAreaView>
  );
}
