import { BackButton, Button, Input } from '@/components/ui';
import { colors } from '@/constants/theme';
import { createDeliveryOrder } from '@/features/customer/services/deliveryOrders';
import { useCurrentLocation } from '@/hooks/useCurrentLocation';
import { formatDisplayAddress, formatShortAddress } from '@/lib';
import { beginDeliveryIntent, confirmDeliveryCreated } from '@/state/deliveryStore';
import { isValidCoordinate } from '@/lib/distance';
import { getDistanceMatrix } from '@/lib/google/mapsApi';
import { useDeliveryStore, useRideStore } from '@/state';
import type { Location } from '@/types';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import React, { useCallback, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { BookForSomeoneModal } from '../booking/BookForSomeoneModal';
import { LocationSearchModal } from '../booking/LocationSearchModal';
import { MapPickerModal } from '../booking/MapPickerModal';
import { CourierSelectionModal } from './CourierSelectionModal';
import { ANY_COURIER_EXPLANATION, useExpressDeliveryEstimate } from './expressDelivery';
import { paymentMethodIcon, PaymentMethodModal } from './PaymentMethodModal';

/**
 * Enter Details — the final order-review step for Express delivery, pushed
 * from ExpressOrderScreen's "Enter details" button. Reads the schedule,
 * courier and route data already chosen there (via useExpressDeliveryEstimate
 * / deliveryStore) instead of re-selecting them here. "From"/"To" can also
 * be changed right here, via the same LocationSearchModal + MapPickerModal
 * DeliveryPlannerSheet uses (see ExpressOrderScreen's identical wiring for
 * why writing rideStore.pickup/destination directly is enough — that
 * screen's own route/fare-recalculation effects pick it up automatically).
 *
 * Order submission calls create_delivery_order() (see
 * src/features/customer/services/deliveryOrders.ts) — never a client-
 * calculated fare. On success it navigates to the delivery confirmation
 * screen; deliveryStore is isolated from rideStore's bookingFor/
 * driverInstructions, which belong to Taxi — see audit_reports/50 and 51.
 */
export function RecipientDetailsScreen() {
  const insets = useSafeAreaInsets();

  const recipient = useDeliveryStore((s) => s.recipient);
  const setRecipient = useDeliveryStore((s) => s.setRecipient);
  const pickupComment = useDeliveryStore((s) => s.pickupComment);
  const setPickupComment = useDeliveryStore((s) => s.setPickupComment);
  const dropoffComment = useDeliveryStore((s) => s.dropoffComment);
  const setDropoffComment = useDeliveryStore((s) => s.setDropoffComment);
  const paymentMethod = useDeliveryStore((s) => s.paymentMethod);
  const setPaymentMethod = useDeliveryStore((s) => s.setPaymentMethod);
  const setCourierOption = useDeliveryStore((s) => s.setCourierOption);
  const courierNote = useDeliveryStore((s) => s.courierNote);
  const setActiveDelivery = useDeliveryStore((s) => s.setActiveDelivery);

  const {
    pickup,
    destination,
    routeDistanceKm,
    routeDurationMinutes,
    schedule,
    courier,
    selectedOption,
    courierOption,
    vehicleForCourier,
    pickupEtaMinutes,
    deliveryByLabel,
    displayPrice,
  } = useExpressDeliveryEstimate();

  const [name, setName] = useState(recipient?.name ?? '');
  const [phone, setPhone] = useState(recipient?.phone ?? '');
  const [showRecipientEditor, setShowRecipientEditor] = useState(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showCourierModal, setShowCourierModal] = useState(false);
  const [showContactPicker, setShowContactPicker] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Pickup/destination edit modals — identical wiring to ExpressOrderScreen's
  // (see that file's doc comment for why writing rideStore directly is
  // enough here, with no second route/fare pipeline).
  const [showPickupSearchModal, setShowPickupSearchModal] = useState(false);
  const [showDestinationSearchModal, setShowDestinationSearchModal] = useState(false);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [mapPickerMode, setMapPickerMode] = useState<'pickup' | 'destination'>('pickup');

  const { location: currentLocation } = useCurrentLocation();
  const { setPickup, setDestination } = useRideStore(
    useShallow((s) => ({ setPickup: s.setPickup, setDestination: s.setDestination })),
  );

  // Generated once per order attempt, then reused for every retry (including
  // across a failed-request retry, and across an app restart via the
  // recovery record -- see beginDeliveryIntent) until the order actually
  // succeeds — a resubmission with the same key returns the original order
  // instead of creating a second one (create_delivery_order()'s idempotency
  // contract).
  const idempotencyKeyRef = useRef<string | null>(null);

  const pickupLabel = pickup ? (formatShortAddress(pickup.address) || 'Pickup location') : 'Pickup location';
  const destinationLabel = destination ? (formatShortAddress(destination.address) || 'Drop-off location') : 'Drop-off location';
  const pickupInitialQuery = pickup ? formatDisplayAddress(pickup.address) : '';
  const destinationInitialQuery = destination ? formatDisplayAddress(destination.address) : '';

  // Real vehicle category from rideStore.vehicleOptions where available (no
  // fabricated vehicle model — see AGENTS.md). "Any nearby courier" has no
  // single guaranteed vehicle -- an eligible motorbike is searched first,
  // and an economy/car driver may fulfill it as a fallback (see
  // audit_reports/106-108) -- so, unlike the explicit Motorbike/Car
  // selections, its subtitle never names one specific vehicle; the
  // ANY_COURIER_EXPLANATION line below covers the pricing/fallback detail.
  const courierSubtitle = courier === 'any'
    ? selectedOption.label
    : [vehicleForCourier?.name, selectedOption.label].filter(Boolean).join(' · ');

  // Drives the recipient Contact row's summary off the live draft (not the
  // committed `recipient`) so it reflects name/phone edits immediately,
  // without requiring an Order tap first.
  const hasRecipientDraft = !!(name.trim() || phone.trim());

  const handleEditPickup = useCallback(() => {
    setShowPickupSearchModal(true);
  }, []);

  const handleEditDestination = useCallback(() => {
    setShowDestinationSearchModal(true);
  }, []);

  // Mirrors DeliveryPlannerSheet.handleSelectPickup / ExpressOrderScreen's
  // identical handler: a result that's literally the same object as
  // currentLocation means "use current location" was tapped in the search
  // modal, so it's kept non-manual and stays pinned to live GPS.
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

  const handlePickupContactPress = useCallback(() => {
    Alert.alert('Coming Soon', "Choosing a pickup contact isn't available yet.");
  }, []);

  const handleImportContact = useCallback(() => {
    setShowContactPicker(true);
  }, []);

  const handleContactImported = useCallback((contact: { name: string; phone: string }) => {
    setName(contact.name);
    setPhone(contact.phone);
  }, []);

  // Recipient name and phone are both required by create_delivery_order()
  // itself (it rejects a blank value), so they are validated here too --
  // this is not an arbitrary new UI restriction, just surfacing the
  // backend's own contract before making a request that would fail it.
  const handleOrder = useCallback(async () => {
    if (isSubmitting) return; // one in-flight submission at a time

    const trimmedName = name.trim();
    const trimmedPhone = phone.trim();

    if (!trimmedName || !trimmedPhone) {
      setShowRecipientEditor(true);
      Alert.alert(
        'Recipient details needed',
        !trimmedName ? "Please enter the recipient's name." : "Please enter the recipient's phone number."
      );
      return;
    }
    if (
      !pickup ||
      !destination ||
      !isValidCoordinate(pickup.latitude, pickup.longitude) ||
      !isValidCoordinate(destination.latitude, destination.longitude)
    ) {
      Alert.alert('Location required', 'Please set your pickup and drop-off locations first.');
      return;
    }
    if (!vehicleForCourier) {
      Alert.alert('Courier unavailable', 'This courier option is not available right now. Please choose another.');
      return;
    }
    // The backend has no "dispatch later" mechanism yet (verified in
    // audit_reports/57) -- every order dispatches immediately, so a
    // scheduled tier here would silently become an ASAP order under its
    // (lower, placeholder) price. Block it instead of submitting something
    // misleading.
    if (schedule !== 'asap') {
      Alert.alert('Coming soon', 'Scheduled delivery isn’t available yet. Choose "As soon as possible" to send your package now.');
      return;
    }

    setIsSubmitting(true);

    // Recorded on the device BEFORE the request goes out (and reused from an
    // earlier request whose answer never arrived), so a crash or lost
    // response can't turn a resubmission into a second order.
    idempotencyKeyRef.current = await beginDeliveryIntent(idempotencyKeyRef.current);

    // Distance Matrix gives the authoritative distance/duration for the
    // server's fare calculation at booking time (mirrors Taxi's
    // rideStore.requestRide()); falls back to the Directions-based route
    // estimate already on rideStore if the API call fails. The fare itself
    // is never computed here -- only these physical trip facts are sent.
    let distanceKm = routeDistanceKm ?? 0;
    let durationMinutes = routeDurationMinutes ?? 0;
    try {
      // With a route estimate to fall back on, a slow lookup is capped so it
      // can't hold up the order (same rule as Taxi's requestRide()).
      const hasRouteEstimate = routeDistanceKm != null && routeDistanceKm > 0;
      const matrix = await getDistanceMatrix([pickup], [destination], 'driving', hasRouteEstimate ? 4000 : undefined);
      const result = matrix?.[0];
      if (result) {
        distanceKm = result.distance.value / 1000;
        durationMinutes = result.duration.value / 60;
      }
    } catch (error) {
      console.error('Distance Matrix lookup failed, using route estimate:', error);
    }

    const submit = (idempotencyKey: string) =>
      createDeliveryOrder({
        idempotencyKey,
        pickup,
        dropoff: destination,
        vehicleType: vehicleForCourier.id,
        paymentMethod,
        distanceKm,
        durationMinutes,
        recipientName: trimmedName,
        recipientPhone: trimmedPhone,
        packageNote: courierNote,
        pickupComment,
        dropoffComment,
        courierTier: courierOption.key,
      });

    let { order, errorMessage } = await submit(idempotencyKeyRef.current);
    if (order && (await confirmDeliveryCreated(idempotencyKeyRef.current, order)) === 'finished_earlier') {
      // The reused key belonged to an earlier request that did go through
      // and has since finished -- this tap is a new order, with a new key.
      idempotencyKeyRef.current = await beginDeliveryIntent(null);
      ({ order, errorMessage } = await submit(idempotencyKeyRef.current));
      if (order) await confirmDeliveryCreated(idempotencyKeyRef.current, order);
    }

    setIsSubmitting(false);

    if (!order) {
      // Form state (name, phone, comments, selections) is left exactly as
      // the passenger entered it, and the same idempotency key is kept, so
      // tapping Order again safely retries the same attempt.
      Alert.alert('Could not place order', errorMessage ?? 'Please check your connection and try again.');
      return;
    }

    setRecipient({ name: trimmedName, phone: trimmedPhone });
    idempotencyKeyRef.current = null; // this attempt succeeded; a future order gets a fresh key

    // Locally-persisted pointer for Activity's active-delivery restoration --
    // no fetch, just this order's own just-returned fields (see
    // deliveryStore.ActiveDeliveryRef).
    setActiveDelivery({
      orderId: order.id,
      orderNumber: order.orderNumber,
      fareAmount: order.fareAmount,
      status: order.status,
      savedAt: new Date().toISOString(),
    });

    router.replace({
      pathname: '/(customer)/delivery/confirmation',
      params: {
        orderId: order.id,
        orderNumber: String(order.orderNumber),
        fareAmount: String(order.fareAmount),
        status: order.status,
      },
    });
  }, [
    isSubmitting,
    name,
    phone,
    pickup,
    destination,
    vehicleForCourier,
    schedule,
    routeDistanceKm,
    routeDurationMinutes,
    paymentMethod,
    courierNote,
    pickupComment,
    dropoffComment,
    courierOption,
    setRecipient,
    setActiveDelivery,
  ]);

  return (
    <SafeAreaView className="flex-1 bg-background" edges={['top']}>
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        {/* Header — same BackButton + centered title pattern used across the
            app's pushed screens (e.g. ProfileScreen). */}
        <View className="flex-row items-center justify-between px-5 py-4">
          <BackButton />
          <Text className="text-primary font-bold text-lg">Enter details</Text>
          <View className="w-12 h-12" />
        </View>

        <ScrollView
          className="px-5"
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: 24 }}
        >
          {/* Selected courier method + vehicle. Tapping reopens the same
              courier-selection sheet used on the Express order form (never
              a second implementation) so the choice can be changed here. */}
          <Pressable
            onPress={() => setShowCourierModal(true)}
            className="bg-white border border-gray-200 rounded-3xl flex-row items-center px-4 py-3"
          >
            <View className="w-11 h-11 rounded-2xl bg-gray-100 items-center justify-center">
              <Ionicons name={courierOption.icon} size={20} color={colors.primary} />
            </View>
            <View className="flex-1 ml-3">
              <Text className="text-primary font-bold text-base">{courierOption.label}</Text>
              {!!courierSubtitle && (
                <Text className="text-secondary text-xs mt-0.5">{courierSubtitle}</Text>
              )}
              {/* Visible on this screen's main scroll -- not only inside
                  CourierSelectionModal -- because "any" is the default
                  selection, so a passenger who never reopens the picker
                  must still see this before tapping Order below. */}
              {courier === 'any' && (
                <Text className="text-secondary text-xs mt-0.5">{ANY_COURIER_EXPLANATION}</Text>
              )}
            </View>
            <Text className="text-primary font-extrabold text-base mr-1">from K{displayPrice}</Text>
            <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
          </Pressable>

          {/* Pickup / drop-off, one unified surface. Each location owns its
              own marker; the vertical accent line lives inside the pickup
              row-group only, so it runs from the From marker down through
              pickup's own rows and ends where the To marker begins — never
              past it (AGENTS.md flat-surface rule: one surface, not nested
              cards, for both locations). */}
          <View className="bg-white border border-gray-200 rounded-3xl px-4 py-4 mt-3">
            {/* Pickup group */}
            <View className="flex-row">
              <View className="w-10 items-center mr-3">
                <View className="w-10 h-10 rounded-2xl bg-gray-100 items-center justify-center">
                  <Ionicons name="cube-outline" size={18} color={colors.primary} />
                </View>
                <View className="w-0.5 flex-1 bg-accent my-1" />
              </View>

              <View className="flex-1">
                <Pressable onPress={handleEditPickup} className="flex-row items-center justify-between pt-2">
                  <View className="flex-1 mr-2">
                    <Text className="text-secondary text-xs">From</Text>
                    <Text className="text-primary font-semibold text-base" numberOfLines={1}>{pickupLabel}</Text>
                  </View>
                  <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
                </Pressable>

                <Input
                  variant="search"
                  placeholder="Comment"
                  value={pickupComment}
                  onChangeText={setPickupComment}
                  rightIcon="attach-outline"
                  className="mt-1"
                />

                <Pressable
                  onPress={handlePickupContactPress}
                  className="flex-row items-center justify-between py-3 border-t border-gray-100 mt-1"
                >
                  <Text className="text-primary text-base">Contact</Text>
                  <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
                </Pressable>
              </View>
            </View>

            <View className="h-px bg-gray-100 my-2" />

            {/* Drop-off group */}
            <View className="flex-row">
              <View className="w-10 items-center mr-3">
                <View className="w-10 h-10 rounded-2xl bg-gray-100 items-center justify-center">
                  <Ionicons name="flag-outline" size={18} color={colors.primary} />
                </View>
              </View>

              <View className="flex-1">
                <Pressable onPress={handleEditDestination} className="flex-row items-center justify-between pt-1">
                  <View className="flex-1 mr-2">
                    <Text className="text-secondary text-xs">To</Text>
                    <Text className="text-primary font-semibold text-base" numberOfLines={1}>{destinationLabel}</Text>
                  </View>
                  <Ionicons name="chevron-forward" size={18} color={colors.secondary} />
                </Pressable>

                <Input
                  variant="search"
                  placeholder="Comment"
                  value={dropoffComment}
                  onChangeText={setDropoffComment}
                  rightIcon="attach-outline"
                  className="mt-1"
                />

                <Pressable
                  onPress={() => setShowRecipientEditor((v) => !v)}
                  className="flex-row items-center justify-between py-3 border-t border-gray-100 mt-1"
                >
                  <View className="flex-1 mr-2">
                    {hasRecipientDraft && !showRecipientEditor ? (
                      <>
                        {!!name.trim() && (
                          <Text className="text-primary font-semibold text-base" numberOfLines={1}>
                            {name.trim()}
                          </Text>
                        )}
                        {!!phone.trim() && (
                          <Text
                            className={name.trim() ? 'text-secondary text-xs mt-0.5' : 'text-primary font-semibold text-base'}
                            numberOfLines={1}
                          >
                            {phone.trim()}
                          </Text>
                        )}
                      </>
                    ) : (
                      <Text className="text-primary text-base">Contact</Text>
                    )}
                  </View>
                  <Ionicons
                    name={showRecipientEditor ? 'chevron-down' : 'chevron-forward'}
                    size={18}
                    color={colors.secondary}
                  />
                </Pressable>

                {showRecipientEditor && (
                  <View className="pb-1 gap-3">
                    <Input
                      label="Recipient name"
                      placeholder="e.g. Jane Banda"
                      value={name}
                      onChangeText={setName}
                      leftIcon="person-outline"
                    />
                    <Input
                      label="Recipient phone"
                      placeholder="e.g. 097 1234567"
                      value={phone}
                      onChangeText={setPhone}
                      leftIcon="call-outline"
                      keyboardType="phone-pad"
                      rightIcon="person-add-outline"
                      onRightIconPress={handleImportContact}
                    />
                  </View>
                )}
              </View>
            </View>
          </View>
        </ScrollView>

        {/* Bottom-pinned order summary + action area. */}
        <View
          className="px-5 pt-3 bg-white border-t border-gray-100"
          style={{ paddingBottom: Math.max(insets.bottom, 12) }}
        >
          <View className="flex-row items-center justify-between mb-3">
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

          {isSubmitting && (
            <Text className="text-secondary text-sm text-center mb-3">Submitting your request…</Text>
          )}

          <View className="flex-row items-center gap-3">
            <Pressable
              onPress={() => setShowPaymentModal(true)}
              className="w-14 h-14 rounded-full bg-gray-100 items-center justify-center"
            >
              <Ionicons name={paymentMethodIcon(paymentMethod)} size={22} color={colors.primary} />
            </Pressable>

            <View className="flex-1">
              <Button variant="accent" size="lg" fullWidth loading={isSubmitting} onPress={handleOrder}>
                Order
              </Button>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>

      <PaymentMethodModal
        visible={showPaymentModal}
        onClose={() => setShowPaymentModal(false)}
        paymentMethod={paymentMethod}
        onSelect={setPaymentMethod}
      />

      <CourierSelectionModal
        visible={showCourierModal}
        onClose={() => setShowCourierModal(false)}
        courier={courier}
        onSelect={setCourierOption}
      />

      {/* Reuses the same device-contacts list/search/confirm UI as Taxi's
          "Book for someone else" (BookForSomeoneModal) -- no second contacts
          picker implementation. */}
      <BookForSomeoneModal
        visible={showContactPicker}
        onClose={() => setShowContactPicker(false)}
        onConfirm={handleContactImported}
        initialValue={name || phone ? { name, phone } : null}
        title="Select recipient contact"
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
