import { BackButton, IconButton } from '@/components/ui';
import { colors } from '@/constants/theme';
import type { DeliveryOrderDetail } from '@/features/customer/services/deliveryOrders';
import {
  completedStageCount,
  paymentMethodLabel,
  stageDescription,
  stageReachedAt,
  TIMELINE_LABELS,
} from './deliveryStatus';
import { useDeliveryOrderSync } from './useDeliveryOrderSync';
import { Ionicons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Image, Linking, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

const STAGE_ICONS: (keyof typeof Ionicons.glyphMap)[] = ['document-text', 'bicycle', 'navigate', 'location', 'cube'];

/** Time a stage was reached; the date is added when it wasn't today (e.g. an order opened from history). */
function formatReachedAt(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

interface InfoRowProps {
  label: string;
  value: string | null | undefined;
  bold?: boolean;
  isLast?: boolean;
}

/** One flat label/value row inside the Delivery Information surface — no per-row card. */
function InfoRow({ label, value, bold, isLast }: InfoRowProps) {
  return (
    <View className={`flex-row items-start justify-between py-3 gap-4 ${isLast ? '' : 'border-b border-background'}`}>
      <Text className="text-secondary text-[13px]">{label}</Text>
      <Text
        className={`text-[13px] text-right flex-1 text-primary ${bold ? 'font-bold' : 'font-semibold'}`}
        numberOfLines={3}
      >
        {value || '—'}
      </Text>
    </View>
  );
}

/** The five-stage timeline, driven only by real backend milestones and timestamps. */
function DeliveryTimeline({ order }: { order: DeliveryOrderDetail }) {
  const reached = completedStageCount(order);
  const isFullyDone = order.status === 'completed';

  return (
    <View className="bg-white rounded-3xl px-5 pt-5 pb-1">
      <Text className="text-lg font-bold text-primary mb-4">Delivery Status</Text>
      {TIMELINE_LABELS.map((label, index) => {
        const isDone = isFullyDone ? index < reached : index < reached - 1;
        const isActive = !isFullyDone && index === reached - 1;
        const isLast = index === TIMELINE_LABELS.length - 1;
        const dotColor = isDone || isActive ? colors.accent : colors.background;
        const iconColor = isDone || isActive ? colors.white : colors.secondary;
        const labelColor = isActive ? colors.accent : isDone ? colors.primary : colors.secondary;
        const textColor = isDone || isActive ? colors.primary : colors.secondary;
        const lineColor = isDone ? colors.accent : colors.gray[200];

        return (
          <View key={label} className="flex-row">
            <View className="items-center mr-4">
              <View
                className="w-8 h-8 rounded-full items-center justify-center"
                style={{ backgroundColor: dotColor }}
              >
                <Ionicons name={isDone ? 'checkmark' : STAGE_ICONS[index]} size={16} color={iconColor} />
              </View>
              {!isLast && <View className="w-0.5 flex-1 mt-1" style={{ backgroundColor: lineColor, minHeight: 24 }} />}
            </View>
            <View className="flex-1 pb-5">
              <View className="flex-row items-center justify-between">
                <Text className="font-bold" style={{ color: labelColor }}>
                  {label}
                </Text>
                <Text className="text-[11px] font-medium text-secondary">
                  {formatReachedAt(stageReachedAt(order, index))}
                </Text>
              </View>
              <Text className="text-sm mt-0.5" style={{ color: textColor }}>
                {stageDescription(order, index)}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

/**
 * Track Delivery — the Customer's map-free view of one delivery order.
 * Reached from the Order Status screen's "Track Delivery" button, the
 * Activity screen's active-delivery banner, a delivery row in Activity
 * history (where it doubles as the order details view) and startup
 * recovery. Always opened with a real orderId; never creates an order.
 *
 * Deliberately map-free for now (audit_reports/125): no MapView, no route or
 * Directions request, no Driver-location rendering, and no device GPS. The
 * shared Map component, the Navigation Engine and Driver telemetry are
 * untouched and still used by Taxi. The order is kept current by
 * useDeliveryOrderSync: one read on focus, then a fresh read only when a
 * lifecycle milestone changes on the order's realtime channel — no polling,
 * no live-location updates, no searching notifications. The header's
 * refresh button stays as a manual fallback.
 *
 * Layout: header, then three sibling surfaces in one scroll view —
 * timeline, Driver contact, and Delivery Information (collapsed by default).
 */
export function DeliveryTrackScreen() {
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ orderId: string }>();
  const orderId = params.orderId;

  const { order, isRefreshing, refresh } = useDeliveryOrderSync(orderId);
  const [isInfoExpanded, setIsInfoExpanded] = useState(false);

  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/(customer)/discover');
  }, []);

  const driverPhone = order?.driver?.driver.phone;
  const handleCall = useCallback(() => {
    if (driverPhone) Linking.openURL(`tel:${driverPhone}`);
  }, [driverPhone]);

  const handleChat = useCallback(() => {
    if (!orderId) return;
    router.push(`/chat/${orderId}`);
  }, [orderId]);

  if (!orderId) {
    return (
      <SafeAreaView className="flex-1 bg-background items-center justify-center px-5" edges={['top', 'bottom']}>
        <Text className="text-primary font-bold text-lg text-center">No delivery order found</Text>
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

  const isCancelledOrExpired = order.status === 'cancelled' || order.status === 'expired';
  const fare = Number(order.fare_amount);

  return (
    <SafeAreaView className="flex-1 bg-background" edges={['top']}>
      {/* Header — same BackButton + centered title pattern used across the app's pushed screens. */}
      <View className="flex-row items-center justify-between px-5 py-4">
        <BackButton onPress={handleBack} />
        <Text className="text-primary font-bold text-lg">Order Status</Text>
        <IconButton icon="refresh" variant="ghost" size="md" onPress={refresh} disabled={isRefreshing} />
      </View>

      <ScrollView
        className="flex-1"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: Math.max(insets.bottom, 16) + 24, gap: 16 }}
      >
        {/* Surface A — timeline, or the terminal message for a cancelled / expired order */}
        {isCancelledOrExpired ? (
          <View className="bg-white rounded-3xl px-5 py-8 items-center">
            <Ionicons name="close-circle" size={40} color={colors.error} />
            <Text className="text-primary font-bold text-lg mt-3 text-center">
              {order.status === 'cancelled' ? 'This delivery was cancelled' : 'No courier was found'}
            </Text>
            {order.cancellation_reason && (
              <Text className="text-secondary text-sm mt-2 text-center">{order.cancellation_reason}</Text>
            )}
          </View>
        ) : (
          <DeliveryTimeline order={order} />
        )}

        {/* Surface B — Driver contact, shown once a courier is assigned */}
        {order.driver && !isCancelledOrExpired && (
          <View className="bg-white rounded-3xl px-5 py-4 flex-row items-center justify-between">
            <View className="flex-row items-center flex-1 mr-3">
              <View className="w-14 h-14 rounded-2xl bg-background items-center justify-center overflow-hidden">
                {order.driver.driver.avatar ? (
                  <Image source={{ uri: order.driver.driver.avatar }} className="w-full h-full" resizeMode="cover" />
                ) : (
                  <Ionicons name="person" size={28} color={colors.secondary} />
                )}
              </View>
              <View className="ml-3 flex-1">
                <Text className="text-primary font-bold" numberOfLines={1}>
                  {order.driver.driver.name}
                </Text>
                <View className="flex-row items-center mt-0.5">
                  <Ionicons name="star" size={12} color={colors.warning} />
                  <Text className="text-secondary text-xs ml-1">
                    {order.driver.driver.rating.toFixed(1)} • {order.driver.driver.tripsCompleted} orders
                  </Text>
                </View>
                {(order.driver.vehicle.model || order.driver.vehicle.plate) && (
                  <Text className="text-secondary text-xs mt-0.5" numberOfLines={1}>
                    {[order.driver.vehicle.model, order.driver.vehicle.plate].filter(Boolean).join(' • ')}
                  </Text>
                )}
              </View>
            </View>
            <View className="flex-row gap-2">
              <IconButton icon="chatbubble-outline" variant="outline" size="md" onPress={handleChat} />
              <IconButton icon="call" variant="accent" size="md" onPress={handleCall} disabled={!driverPhone} />
            </View>
          </View>
        )}

        {/* Surface C — Delivery Information, collapsed by default */}
        <View className="bg-white rounded-3xl px-5">
          <Pressable
            onPress={() => setIsInfoExpanded((value) => !value)}
            accessibilityRole="button"
            accessibilityState={{ expanded: isInfoExpanded }}
            accessibilityLabel="Delivery Information"
            className="flex-row items-center justify-between py-4"
          >
            <View className="flex-1 mr-3">
              <Text className="text-lg font-bold text-primary">Delivery Information</Text>
              <Text className="text-secondary text-xs mt-0.5">Order #2GO-{order.order_number}</Text>
            </View>
            <Ionicons name={isInfoExpanded ? 'chevron-up' : 'chevron-down'} size={20} color={colors.primary} />
          </Pressable>

          {isInfoExpanded && (
            <View className="border-t border-background pb-1">
              <InfoRow label="Pickup location" value={order.pickup_address} />
              {order.pickup_comment ? <InfoRow label="Pickup instructions" value={order.pickup_comment} /> : null}
              <InfoRow label="Drop-off location" value={order.dropoff_address} />
              {order.dropoff_comment ? <InfoRow label="Drop-off instructions" value={order.dropoff_comment} /> : null}
              <InfoRow label="Recipient name" value={order.recipient_name} />
              <InfoRow label="Recipient phone" value={order.recipient_phone} />
              <InfoRow label="Package description" value={order.package_note || 'No description added'} />
              <InfoRow label="Payment method" value={paymentMethodLabel(order.payment_method)} />
              {Number.isFinite(fare) && fare > 0 ? <InfoRow label="Fare" value={`ZMW ${fare.toFixed(2)}`} /> : null}
              <InfoRow label="Order reference" value={`#2GO-${order.order_number}`} bold isLast />
            </View>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
