import React from 'react';
import { View, Text, Pressable, Image } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Pill } from '@/components/ui';
import type { RideHistoryItem } from '@/features/customer/types';

interface RideListItemProps {
  ride: RideHistoryItem;
  onPress: (id: string) => void;
  /** Omits the top divider when this is the first row in the shared list surface. */
  isFirst?: boolean;
}

// Vehicle icon mapping
const vehicleIcons: Record<string, keyof typeof Ionicons.glyphMap> = {
  economy: 'car-outline',
  fastest: 'flash-outline',
  comfort: 'car-sport-outline',
  bike: 'bicycle-outline',
  truck: 'bus-outline',
};

// Status config
const statusConfig: Record<string, { label: string; variant: 'success' | 'error' | 'warning' }> = {
  completed: { label: 'Completed', variant: 'success' },
  cancelled: { label: 'Cancelled', variant: 'error' },
  scheduled: { label: 'Scheduled', variant: 'warning' },
};

/**
 * Ride history list item
 */
export function RideListItem({ ride, onPress, isFirst = false }: RideListItemProps) {
  const status = statusConfig[ride.status];
  // Deliveries always show a package icon here regardless of courier vehicle
  // -- the "Delivery" label above already says what this item is; vehicle
  // icons stay reserved for Taxi's own vehicle-category meaning.
  const vehicleIcon = ride.mode === 'delivery' ? 'cube-outline' : vehicleIcons[ride.vehicleType] || 'car-outline';
  
  // Format date
  const formatDate = (date: Date) => {
    const d = new Date(date);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    
    if (d.toDateString() === today.toDateString()) {
      return `Today, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } else if (d.toDateString() === yesterday.toDateString()) {
      return `Yesterday, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    return d.toLocaleDateString([], { 
      month: 'short', 
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };
  
  return (
    <Pressable
      onPress={() => onPress(ride.id)}
      className={`px-4 py-4 active:bg-gray-50 ${isFirst ? '' : 'border-t border-gray-100'}`}
    >
      {/* Header */}
      <View className="flex-row items-center justify-between mb-2">
        <View className="flex-row items-center">
          <View className="w-10 h-10 rounded-full bg-gray-100 items-center justify-center">
            <Ionicons name={vehicleIcon} size={20} color="#26344F" />
          </View>
          <View className="ml-3">
            <Text className="text-primary font-semibold">
              {ride.mode === 'taxi' ? 'Taxi Ride' : 'Delivery'}
            </Text>
            <Text className="text-secondary text-xs">
              {formatDate(ride.date)}
            </Text>
          </View>
        </View>
        
        <View className="items-end">
          <Pill 
            label={status.label} 
            variant={status.variant} 
            size="sm"
          />
          {ride.fare && (
            <Text className="text-primary font-bold mt-1">
              K{ride.fare}
            </Text>
          )}
        </View>
      </View>
      
      {/* Route */}
      <View className="pt-2 border-t border-gray-100">
        {/* Pickup */}
        <View className="flex-row items-start mb-1.5">
          <View className="w-5 items-center">
            <View className="w-2 h-2 rounded-full bg-success" />
            <View className="w-0.5 h-4 bg-gray-200 mt-0.5" />
          </View>
          <Text className="text-primary text-xs ml-2 flex-1" numberOfLines={1}>
            {ride.pickup.address}
          </Text>
        </View>

        {/* Destination */}
        <View className="flex-row items-start">
          <View className="w-5 items-center">
            <View className="w-2 h-2 rounded-full bg-accent" />
          </View>
          <Text className="text-primary text-xs ml-2 flex-1" numberOfLines={1}>
            {ride.destination.address}
          </Text>
        </View>
      </View>

      {/* Order reference + recipient (delivery only) — same flat surface,
          same divider convention as the driver-info block below; a Taxi
          ride never has orderNumber/recipientName set, so this never renders
          for one. */}
      {ride.mode === 'delivery' && (ride.orderNumber || ride.recipientName) && (
        <View className="flex-row items-center justify-between mt-2 pt-2 border-t border-gray-100">
          {ride.orderNumber ? (
            <Text className="text-secondary text-xs">#2GO-{ride.orderNumber}</Text>
          ) : <View />}
          {ride.recipientName && (
            <Text className="text-primary text-xs font-medium" numberOfLines={1}>
              To: {ride.recipientName}
            </Text>
          )}
        </View>
      )}

      {/* Driver info (if completed) */}
      {ride.driver && ride.status === 'completed' && (
        <View className="flex-row items-center justify-between mt-2 pt-2 border-t border-gray-100">
          <View className="flex-row items-center flex-1">
            {/* Driver Avatar */}
            <View className="w-10 h-10 rounded-full bg-gray-200 items-center justify-center overflow-hidden">
              {ride.driver.avatar ? (
                <Image
                  source={{ uri: ride.driver.avatar }}
                  className="w-10 h-10 rounded-full"
                  resizeMode="cover"
                />
              ) : (
                <Ionicons name="person" size={20} color="#7B8387" />
              )}
            </View>
            <View className="ml-2 flex-1">
              <Text className="text-primary font-semibold text-sm">
                {ride.driver.name}
              </Text>
              <View className="flex-row items-center">
                <Ionicons name="star" size={12} color="#FFB800" />
                <Text className="text-secondary text-xs ml-1">
                  {ride.driver.rating.toFixed(1)}
                </Text>
              </View>
            </View>
          </View>
          
          {ride.rating && (
            <View className="flex-row items-center">
              {[1, 2, 3, 4, 5].map((star) => (
                <Ionicons
                  key={star}
                  name={star <= ride.rating! ? 'star' : 'star-outline'}
                  size={14}
                  color={star <= ride.rating! ? '#FFB800' : '#CBD5E1'}
                />
              ))}
            </View>
          )}
        </View>
      )}
    </Pressable>
  );
}

