import { Button } from '@/components/ui';
import { colors } from '@/constants/theme';
import { calculateDistanceKm } from '@/lib/distance';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import type { IncomingRequest } from '../types';

interface DeliveryRequestCardProps {
  request: IncomingRequest;
  onAccept: (id: string) => void;
  onDecline: (id: string) => void;
}

/** "cash" is the only payment method the backend currently accepts (see
 *  payment_method_enabled()); this label map exists purely so a future
 *  method shows its own word instead of silently falling back to "Cash". */
const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: 'Cash',
  mobile_money: 'Mobile Money',
  card: 'Card',
};

/**
 * Delivery-specific incoming-request presentation. Rendered by RequestCard
 * when request.orderType === 'delivery', in place of (never alongside) the
 * Taxi layout -- same flat, unified single-surface pattern as the Taxi card
 * (AGENTS.md's Flat, Unified Surface Design: one sheet, hairline dividers
 * between sections, no nested cards), same accept/decline callbacks, same
 * polling/accept/decline machinery in driverStore -- this component only
 * changes what is displayed, never how an offer is fetched or answered.
 *
 * Deliberately never shows recipient name/phone or the pickup/drop-off
 * comments: get_my_dispatch_offer_v3() never selects those (see that
 * migration's own comment). That data only exists on IncomingRequest.
 * deliveryDetails, which driverStore populates after acceptRequest()
 * succeeds -- i.e. once this offer card is no longer on screen at all. The
 * package row shows the customer's own free-text package_note (there is no
 * separate weight/category field anywhere in the schema -- a structured
 * breakdown like "Documents - up to 10 kg" would be fabricated, so this card
 * never invents one), falling back to a neutral placeholder when the
 * customer left it blank.
 */
export function DeliveryRequestCard({ request, onAccept, onDecline }: DeliveryRequestCardProps) {
  const [timeLeft, setTimeLeft] = useState(() =>
    Math.max(0, Math.ceil((new Date(request.expiresAt).getTime() - Date.now()) / 1000))
  );

  // The order's own real route distance/duration (set at creation from
  // Google's Distance Matrix -- see create_delivery_order()), authoritative
  // and preferred over a straight-line guess. Falls back to the same
  // Haversine + speed-heuristic the Taxi card uses only if the offer predates
  // get_my_dispatch_offer_v3 (null trip_distance_km/trip_duration_minutes).
  const hasAuthoritativeTrip = request.tripDistanceKm != null && request.tripDurationMinutes != null;
  const destinationDistance =
    request.tripDistanceKm ??
    calculateDistanceKm(
      request.pickup.latitude,
      request.pickup.longitude,
      request.destination.latitude,
      request.destination.longitude
    );
  const destinationTime = hasAuthoritativeTrip
    ? Math.max(1, Math.round(request.tripDurationMinutes as number))
    : Math.max(1, Math.round((destinationDistance / 40) * 60));

  useEffect(() => {
    const expiresAt = new Date(request.expiresAt).getTime();

    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setTimeLeft(remaining);
      if (remaining === 0) clearInterval(interval);
    }, 1000);

    return () => clearInterval(interval);
  }, [request.expiresAt]);

  const minutes = String(Math.floor(timeLeft / 60)).padStart(2, '0');
  const seconds = String(timeLeft % 60).padStart(2, '0');

  const paymentLabel = request.paymentMethod ? (PAYMENT_METHOD_LABELS[request.paymentMethod] ?? request.paymentMethod) : 'Cash';

  return (
    // Three regions on one surface: header + countdown (fixed), details
    // (shrinks and scrolls only when the screen is too short), and the
    // Accept/Decline row (fixed, always visible). The dashboard's
    // SafeAreaView already adds the bottom inset, so only a small pb-4 here.
    <View className="shrink bg-white rounded-t-3xl pt-3 pb-4 px-5 shadow-lg border-t border-gray-100">
      {/* Drag handle */}
      <View className="w-10 h-1 bg-gray-200 rounded-full mx-auto mb-4" />

      {/* Header */}
      <View className="flex-row items-center mb-5">
        <Pressable
          onPress={() => onDecline(request.id)}
          hitSlop={8}
          className="w-8 h-8 rounded-full bg-gray-100 items-center justify-center mr-3"
        >
          <Ionicons name="close" size={18} color={colors.primary} />
        </Pressable>
        <Text className="text-xl font-bold text-primary flex-1">Delivery request</Text>
      </View>

      {/* Countdown + type chip */}
      <View className="flex-row items-center justify-between mb-5">
        <View>
          <Text className="text-2xl font-bold text-primary">
            {minutes}:{seconds}
          </Text>
          <Text className="text-secondary text-xs mt-0.5">Offer expires in</Text>
        </View>
        <View className="bg-accent/10 flex-row items-center px-3 py-1.5 rounded-full">
          <Ionicons name="cube" size={16} color={colors.accent} />
          <Text className="text-accent font-bold text-xs ml-1.5">Delivery</Text>
        </View>
      </View>

      {/* Pickup / Drop-off / Package -- one unified surface, hairline dividers */}
      <ScrollView className="shrink grow-0 border-t border-gray-100" bounces={false}>
        <View className="flex-row items-center py-4 border-b border-gray-100">
          <Ionicons name="location" size={20} color={colors.accent} />
          <View className="ml-3 flex-1">
            <Text className="text-secondary text-xs">Pickup</Text>
            <Text className="text-primary font-bold text-base mt-0.5" numberOfLines={1}>
              {request.pickup.address}
            </Text>
          </View>
        </View>

        <View className="flex-row items-center py-4 border-b border-gray-100">
          <Ionicons name="location" size={20} color={colors.primary} />
          <View className="ml-3 flex-1">
            <Text className="text-secondary text-xs">Drop-off</Text>
            <Text className="text-primary font-bold text-base mt-0.5" numberOfLines={1}>
              {request.destination.address}
            </Text>
          </View>
        </View>

        {/* Package description (get_my_dispatch_offer_v3's package_note --
            not private, unlike recipient/courier details above). */}
        <View className="flex-row items-center py-4 border-b border-gray-100">
          <Ionicons name="cube-outline" size={20} color={colors.primary} />
          <View className="ml-3 flex-1">
            <Text className="text-secondary text-xs">Package</Text>
            <Text
              className={`text-base mt-0.5 ${request.packageDescription ? 'font-bold text-primary' : 'italic text-secondary text-sm'}`}
              numberOfLines={2}
            >
              {request.packageDescription || 'No description provided'}
            </Text>
          </View>
        </View>

        {/* Distance / Estimated time */}
        <View className="flex-row items-center py-4 border-b border-gray-100">
          <View className="flex-1 flex-row items-center">
            <MaterialCommunityIcons name="map-marker-distance" size={20} color={colors.primary} />
            <View className="ml-3">
              <Text className="text-secondary text-xs">Distance</Text>
              <Text className="text-primary font-bold text-base mt-0.5">{destinationDistance.toFixed(1)} km</Text>
            </View>
          </View>
          <View className="w-px h-8 bg-gray-100 mx-3" />
          <View className="flex-1 flex-row items-center">
            <Ionicons name="time-outline" size={20} color={colors.primary} />
            <View className="ml-3">
              <Text className="text-secondary text-xs">Estimated time</Text>
              <Text className="text-primary font-bold text-base mt-0.5">{destinationTime} min</Text>
            </View>
          </View>
        </View>

        {/* Payment / Fare */}
        <View className="flex-row items-center py-4">
          <View className="flex-1 flex-row items-center">
            <MaterialCommunityIcons name="cash" size={20} color={colors.primary} />
            <View className="ml-3">
              <Text className="text-secondary text-xs">Payment</Text>
              <Text className="text-primary font-bold text-base mt-0.5">{paymentLabel}</Text>
            </View>
          </View>
          <View className="w-px h-8 bg-gray-100 mx-3" />
          <View className="flex-1 flex-row items-center">
            {/* Neutral package icon -- never request.vehicleType. A "Delivery"
                job can be fulfilled by any eligible courier (including an
                economy/car driver offered an "Any nearby courier" fallback;
                see audit_reports/106 and /108), so this row must never imply
                a specific vehicle. */}
            <Ionicons name="cube-outline" size={20} color={colors.primary} />
            <View className="ml-3">
              <Text className="text-secondary text-xs">Fare</Text>
              <Text className="text-primary font-bold text-base mt-0.5">ZMW {request.estimatedFare.toFixed(2)}</Text>
            </View>
          </View>
        </View>
      </ScrollView>

      {/* Action Buttons -- outside the scroll area, always visible */}
      <View className="flex-row justify-between gap-4 pt-3 border-t border-gray-100">
        <Button
          variant="outline"
          onPress={() => onDecline(request.id)}
          className="flex-1 bg-white border-gray-300"
        >
          Decline
        </Button>
        <Button
          variant="accent"
          onPress={() => onAccept(request.id)}
          className="flex-1 shadow-sm"
        >
          Accept delivery
        </Button>
      </View>
    </View>
  );
}
