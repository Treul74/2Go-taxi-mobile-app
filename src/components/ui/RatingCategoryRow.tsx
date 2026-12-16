import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';
import { RatingStars } from './RatingStars';

interface RatingCategoryRowProps {
  icon: keyof typeof Ionicons.glyphMap;
  iconBgClassName: string;
  iconColor: string;
  label: string;
  value: number;
  onChange: (v: number) => void;
  /** Omit the bottom divider on the last row of a group. */
  isLast?: boolean;
}

/**
 * One row of a rating-category group (icon, label, star input) — used
 * inside one shared flat surface per screen, with a divider between rows
 * instead of each row having its own card.
 */
export function RatingCategoryRow({
  icon,
  iconBgClassName,
  iconColor,
  label,
  value,
  onChange,
  isLast = false,
}: RatingCategoryRowProps) {
  return (
    <View
      className={`px-4 py-4 flex-row items-center ${isLast ? '' : 'border-b border-gray-100'}`}
    >
      <View className={`w-10 h-10 rounded-full ${iconBgClassName} items-center justify-center`}>
        <Ionicons name={icon} size={20} color={iconColor} />
      </View>
      <View className="flex-1 ml-3">
        <Text className="text-primary font-semibold text-sm">{label}</Text>
      </View>
      <RatingStars size="sm" value={value} onChange={onChange} />
    </View>
  );
}
