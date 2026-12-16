import React, { useEffect } from 'react';
import { View, Text, Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Animated, {
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { Card, Pill } from '@/components/ui';

interface ServicePreferencesProps {
  deliveryEnabled: boolean;
  /** Disabled while a request to persist the new value is in flight, so a
   * second tap can't race the first (mirrors OnlineToggle's confirm-before-
   * UI-change contract: the switch only reflects the value InsForge confirmed). */
  isUpdating: boolean;
  onToggleDelivery: (next: boolean) => void;
}

/** Compact animated switch, same track/thumb visual language as OnlineToggle
 * (src/features/driver/components/OnlineToggle.tsx) but without its
 * online/offline-specific confirmation copy -- this one toggles a service
 * preference, not availability. */
function PreferenceSwitch({
  value,
  disabled,
  onChange,
}: {
  value: boolean;
  disabled: boolean;
  onChange: () => void;
}) {
  const progress = useSharedValue(value ? 1 : 0);

  useEffect(() => {
    progress.value = withSpring(value ? 1 : 0, { damping: 20, stiffness: 200 });
  }, [value]);

  const trackStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(progress.value, [0, 1], ['#9CA3AF', '#FE5035']),
  }));
  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * 20 }],
  }));

  return (
    <Pressable
      onPress={onChange}
      disabled={disabled}
      className={disabled ? 'py-2 opacity-50' : 'py-2'}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
    >
      <Animated.View className="w-12 h-7 rounded-full flex-row items-center px-1" style={trackStyle}>
        <Animated.View
          style={[thumbStyle, { width: 20, height: 20, borderRadius: 10 }]}
          className="bg-white shadow-sm"
        />
      </Animated.View>
    </Pressable>
  );
}

/**
 * Service Preferences — one flat, unified surface with the two service
 * rows side by side with a divider, per AGENTS.md's Flat, Unified Surface
 * Design rule. Taxi has no backend opt-out (every approved driver already
 * receives Taxi offers for their vehicle type), so it's shown as the
 * always-on default rather than a second functional toggle that would
 * silently do nothing. Delivery is the one real control, bound to
 * drivers.delivery_enabled.
 */
export function ServicePreferences({ deliveryEnabled, isUpdating, onToggleDelivery }: ServicePreferencesProps) {
  return (
    <Card variant="outlined" padding="none" radius="xl">
      <Text className="text-secondary text-xs uppercase tracking-wide px-4 pt-4 pb-2">
        Service Preferences
      </Text>

      {/* Taxi row */}
      <View className="flex-row items-center px-4 py-4">
        <View className="w-10 h-10 rounded-full bg-gray-100 items-center justify-center">
          <Ionicons name="car-outline" size={20} color="#26344F" />
        </View>
        <View className="ml-3 flex-1">
          <Text className="text-primary font-medium">Accept Taxi requests</Text>
          <Text className="text-secondary text-sm">Always on for approved drivers</Text>
        </View>
        <Pill label="Always On" icon="checkmark-circle" variant="success" size="sm" />
      </View>

      {/* Delivery row */}
      <View className="flex-row items-center px-4 py-4 border-t border-gray-100">
        <View className="w-10 h-10 rounded-full bg-gray-100 items-center justify-center">
          <Ionicons name="cube-outline" size={20} color="#26344F" />
        </View>
        <View className="ml-3 flex-1">
          <Text className="text-primary font-medium">Accept Delivery requests</Text>
          <Text className="text-secondary text-sm">
            {deliveryEnabled
              ? "You'll receive delivery offers while online"
              : "Turn on to receive delivery offers"}
          </Text>
        </View>
        <PreferenceSwitch value={deliveryEnabled} disabled={isUpdating} onChange={() => onToggleDelivery(!deliveryEnabled)} />
      </View>
    </Card>
  );
}
