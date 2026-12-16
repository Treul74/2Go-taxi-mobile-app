import React from 'react';
import { View } from 'react-native';
import { Card } from '@/components/ui';
import { StatsCardContent, type StatsCardContentProps } from './StatsCard';

interface StatsRowProps {
  left: StatsCardContentProps;
  right: StatsCardContentProps;
}

/**
 * Two stat metrics sharing one flat Card surface, divided by a single
 * vertical rule — replaces a pair of independently-shadowed StatsCards
 * with one unified surface (AGENTS.md Flat Layout Rule).
 */
export function StatsRow({ left, right }: StatsRowProps) {
  return (
    <Card variant="default" padding="md" radius="xl">
      <View className="flex-row">
        <View className="flex-1">
          <StatsCardContent {...left} />
        </View>
        <View className="w-px self-stretch bg-gray-100 mx-4" />
        <View className="flex-1">
          <StatsCardContent {...right} />
        </View>
      </View>
    </Card>
  );
}
