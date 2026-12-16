import { BackButton, Button } from '@/components/ui';
import { colors } from '@/constants/theme';
import { type DeliveryOrderStatus } from '@/features/customer/services/deliveryOrders';
import { type OrderStatus } from '@/features/customer/services/orders';
import { completedStageCount, etaLabel, statusCopy, TERMINAL_STATUSES, TIMELINE_LABELS } from './deliveryStatus';
import { useDeliveryStore } from '@/state';
import { useDeliveryOrderSync } from './useDeliveryOrderSync';
import { Ionicons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { ActivityIndicator, Image, ScrollView, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

const heroImage = require('@/assets/images/delivery/delivery-hero.png');

/**
 * Order Status — shown right after a delivery order is placed. Reached from
 * RecipientDetailsScreen.handleOrder, whose params (orderId/orderNumber/
 * fareAmount/status) seed the first render so it never flashes a spinner.
 * useDeliveryOrderSync then keeps the order current: one read on focus, and
 * a fresh read only when a lifecycle milestone changes on the order's
 * realtime channel (Driver accepted, at pickup, started, at drop-off,
 * delivered, cancelled, expired), so "Finding a courier…" resolves to
 * "Courier Found!" as soon as a Driver accepts. No polling, no live location
 * and no searching notifications (audit_reports/125). "Track Delivery"
 * opens the map-free /(customer)/delivery/track for the full timeline and
 * Driver contact.
 */
export function DeliveryConfirmationScreen() {
  const insets = useSafeAreaInsets();
  const resetDeliveryDraft = useDeliveryStore((s) => s.reset);

  const params = useLocalSearchParams<{
    orderId: string;
    orderNumber?: string;
    fareAmount?: string;
    status?: string;
    snapshot?: string;
  }>();
  const orderId = params.orderId;

  // First-render seed from navigation params (a freshly placed order has no
  // driver or timestamps yet). Replaced by the live order as soon as
  // useDeliveryOrderSync's first read returns.
  const seedOrder: DeliveryOrderStatus | null = useMemo(() => {
    if (!orderId) return null;
    if (params.snapshot) {
      try {
        return JSON.parse(params.snapshot) as DeliveryOrderStatus;
      } catch {
        return null;
      }
    }
    if (!params.status) return null;
    return {
      id: orderId,
      status: params.status as OrderStatus,
      order_number: Number(params.orderNumber) || 0,
      driver_id: null,
      driver_heading: null,
      driver_current_lat: null,
      driver_current_lng: null,
      estimated_arrival_minutes: null,
      distance_to_pickup_km: null,
      trip_started_at: null,
      driver_arrived_at: null,
      accepted_at: null,
      completed_at: null,
      fare_amount: Number(params.fareAmount) || 0,
      updated_at: null,
      trip_duration_minutes: null,
    };
  }, [orderId, params.snapshot, params.status, params.orderNumber, params.fareAmount]);
  const { order: liveOrder } = useDeliveryOrderSync(orderId);
  const order: DeliveryOrderStatus | null = liveOrder ?? seedOrder;
  const draftClearedRef = useRef(false);

  // The draft (recipient, comments, courier/schedule choice) is no longer
  // needed once this screen is actually showing a real order — cleared once,
  // the first time that's true, regardless of which status the order is in.
  useEffect(() => {
    if (order && !draftClearedRef.current) {
      draftClearedRef.current = true;
      resetDeliveryDraft();
    }
  }, [order, resetDeliveryDraft]);

  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/(customer)/discover');
  }, []);

  const handleDone = useCallback(() => {
    router.dismissTo('/(customer)/discover');
  }, []);

  const handleTrackDelivery = useCallback(() => {
    if (!orderId) return;
    router.push({ pathname: '/(customer)/delivery/track', params: { orderId } });
  }, [orderId]);

  if (!orderId) {
    return (
      <SafeAreaView className="flex-1 bg-background items-center justify-center px-5" edges={['top', 'bottom']}>
        <Text className="text-primary font-bold text-lg text-center">No delivery order found</Text>
        <Button variant="accent" size="lg" className="mt-6" onPress={handleBack}>
          Back
        </Button>
      </SafeAreaView>
    );
  }

  if (!order) {
    return (
      <SafeAreaView className="flex-1 bg-background items-center justify-center" edges={['top', 'bottom']}>
        <ActivityIndicator size="large" color={colors.accent} />
      </SafeAreaView>
    );
  }

  const isTerminal = TERMINAL_STATUSES.includes(order.status);
  const isCancelledOrExpired = order.status === 'cancelled' || order.status === 'expired';
  const { headline, subtext } = statusCopy(order, order.order_number);
  const completedStages = completedStageCount(order);

  // Still searching: a spinner, never a success checkmark -- creating the
  // order is not a courier accepting it.
  const isSearching = order.status === 'pending';
  const badgeColor = isCancelledOrExpired ? colors.error : colors.accent;
  const badgeIcon = isCancelledOrExpired ? 'close' : 'checkmark';

  return (
    <SafeAreaView className="flex-1 bg-background" edges={['top']}>
      {/* Header — same BackButton + centered title + spacer pattern used across
          the app's pushed screens (e.g. RecipientDetailsScreen). */}
      <View className="flex-row items-center justify-between px-5 py-4">
        <BackButton onPress={handleBack} />
        <Text className="text-primary font-bold text-lg">Order Status</Text>
        <View className="w-12 h-12" />
      </View>

      <ScrollView
        className="flex-1 px-5"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', paddingBottom: 24 }}
      >
        {/* Hero illustration */}
        <View className="items-center mb-8">
          <View className="relative w-56 h-56">
            <View className="w-56 h-56 rounded-full bg-white items-center justify-center overflow-hidden shadow-lg">
              <Image source={heroImage} className="w-full h-full" resizeMode="cover" />
            </View>
            <View
              className="absolute bottom-0 right-1 w-14 h-14 rounded-full items-center justify-center border-4 border-background"
              style={{ backgroundColor: badgeColor }}
            >
              {isSearching ? (
                <ActivityIndicator size="small" color={colors.white} />
              ) : (
                <Ionicons name={badgeIcon} size={26} color={colors.white} />
              )}
            </View>
          </View>
        </View>

        {/* Headline + status message */}
        <View className="items-center">
          <Text className="text-primary font-extrabold text-2xl text-center">{headline}</Text>
          <Text className="text-secondary text-base text-center mt-3 leading-6">{subtext}</Text>
        </View>

        {!isCancelledOrExpired && (
          <>
            {/* Estimated delivery — one flat white surface, no nested card */}
            <View className="mt-8 bg-white rounded-3xl px-5 py-5 flex-row items-center">
              <View className="w-12 h-12 rounded-2xl bg-background items-center justify-center">
                <Ionicons name="time-outline" size={22} color={colors.primary} />
              </View>
              <View className="ml-4">
                <Text className="text-secondary text-xs font-bold uppercase tracking-wide">
                  {order.status === 'completed' ? 'Delivered' : 'Estimated Delivery'}
                </Text>
                <Text className="text-primary font-bold text-lg mt-0.5">
                  {order.status === 'completed' ? 'Package delivered' : etaLabel(order)}
                </Text>
              </View>
            </View>

            {/* Timeline — one shared surface. Each stage is an equal-width
                column (dot + connecting half-lines + its own label all in
                the same column), so every label stays centred under its own
                dot and wraps instead of overlapping its neighbours,
                whatever its text length or the screen's width. */}
            <View className="mt-8 flex-row">
              {TIMELINE_LABELS.map((label, index) => {
                const isDone = index < completedStages;
                const lineDone = index < completedStages - 1;
                const isFirst = index === 0;
                const isLast = index === TIMELINE_LABELS.length - 1;
                return (
                  <View key={label} className="flex-1 items-center">
                    <View className="flex-row items-center w-full">
                      <View
                        className="flex-1 h-0.5"
                        style={{ backgroundColor: isFirst ? 'transparent' : lineDone ? colors.accent : colors.gray[200] }}
                      />
                      <View
                        className="w-6 h-6 rounded-full items-center justify-center"
                        style={{ backgroundColor: isDone ? colors.accent : colors.gray[200] }}
                      >
                        {isDone && <Ionicons name="checkmark" size={14} color={colors.white} />}
                      </View>
                      <View
                        className="flex-1 h-0.5"
                        style={{ backgroundColor: isLast ? 'transparent' : lineDone ? colors.accent : colors.gray[200] }}
                      />
                    </View>
                    <Text
                      className="text-[10px] font-bold text-center mt-2"
                      style={{ color: isDone ? colors.accent : colors.secondary }}
                    >
                      {label}
                    </Text>
                  </View>
                );
              })}
            </View>
          </>
        )}
      </ScrollView>

      {/* Bottom-pinned action — Track Delivery while active, Done once finished/cancelled/expired */}
      <View className="px-5" style={{ paddingBottom: Math.max(insets.bottom, 16) }}>
        {isTerminal ? (
          <Button variant="accent" size="lg" fullWidth onPress={handleDone}>
            Done
          </Button>
        ) : (
          <Button variant="accent" size="lg" fullWidth onPress={handleTrackDelivery}>
            Track Delivery
          </Button>
        )}
      </View>
    </SafeAreaView>
  );
}
