import React from 'react';
import { View, Text } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Card, SkeletonBox } from '@/components/ui';

export interface StatsCardContentProps {
  title: string;
  value: string | number;
  subtitle?: string;
  /** Colors and bolds the subtitle, e.g. a status like "Below minimum" — defaults to secondary gray. */
  subtitleColor?: string;
  icon: keyof typeof Ionicons.glyphMap;
  iconColor?: string;
  trend?: 'up' | 'down' | 'neutral';
  trendValue?: string;
  /** Shows a skeleton in place of the value while data is still loading. */
  isLoading?: boolean;
}

interface StatsCardProps extends StatsCardContentProps {}

/**
 * The icon/title/value/subtitle content of one stat tile, with no surface
 * of its own — used standalone by StatsCard (wrapped in a Card) and by
 * StatsRow (two of these sharing one Card, divided by a vertical rule)
 * so a paired stat layout never nests a Card inside a Card.
 */
export function StatsCardContent({
  title,
  value,
  subtitle,
  subtitleColor,
  icon,
  iconColor = '#FE5035',
  trend,
  trendValue,
  isLoading = false,
}: StatsCardContentProps) {
  const trendColors = {
    up: '#00D26A',
    down: '#EF4444',
    neutral: '#7B8387',
  };

  const trendIcons: Record<string, keyof typeof Ionicons.glyphMap> = {
    up: 'trending-up',
    down: 'trending-down',
    neutral: 'remove',
  };

  return (
    <View>
      <View className="flex-row items-start justify-between mb-2">
        <View
          className="w-10 h-10 rounded-full items-center justify-center"
          style={{ backgroundColor: `${iconColor}15` }}
        >
          <Ionicons name={icon} size={20} color={iconColor} />
        </View>

        {trend && trendValue && (
          <View className="flex-row items-center">
            <Ionicons
              name={trendIcons[trend]}
              size={14}
              color={trendColors[trend]}
            />
            <Text
              className="text-xs font-medium ml-1"
              style={{ color: trendColors[trend] }}
            >
              {trendValue}
            </Text>
          </View>
        )}
      </View>

      <Text className="text-secondary text-xs uppercase tracking-wide">
        {title}
      </Text>

      {isLoading ? (
        <SkeletonBox width={70} height={24} style={{ marginTop: 4 }} />
      ) : (
        <Text className="text-primary font-bold text-2xl mt-1">
          {value}
        </Text>
      )}

      {subtitle && (
        <Text
          className={`text-xs mt-0.5 ${subtitleColor ? 'font-bold' : 'text-secondary'}`}
          style={subtitleColor ? { color: subtitleColor } : undefined}
        >
          {subtitle}
        </Text>
      )}
    </View>
  );
}

/**
 * Stats card for driver dashboard
 * Shows earnings, rating, trips etc.
 */
export function StatsCard(props: StatsCardProps) {
  return (
    <Card variant="default" padding="md" radius="xl" className="flex-1">
      <StatsCardContent {...props} />
    </Card>
  );
}
