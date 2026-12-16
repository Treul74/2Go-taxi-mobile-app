import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';

interface VehicleFareRowProps {
  vehicle: { color: string; model: string; plate: string };
  fare: number;
}

/**
 * Flat vehicle + fare row shown inside the active-trip card, on both the
 * customer map overlay (ActiveTripCard) and the full trip screen
 * (app/(customer)/trip.tsx) — single shared surface, no nested backgrounds.
 */
export function VehicleFareRow({ vehicle, fare }: VehicleFareRowProps) {
  return (
    <View className="flex-row items-center mt-4 pt-4 border-t border-gray-100">
      <Ionicons name="car" size={24} color="#26344F" />
      <View className="ml-3 flex-1">
        <Text className="text-primary font-semibold">
          {vehicle.color} {vehicle.model}
        </Text>
        <Text className="text-secondary text-sm">{vehicle.plate}</Text>
      </View>
      <Text className="text-primary font-bold text-lg">K{fare}</Text>
    </View>
  );
}
