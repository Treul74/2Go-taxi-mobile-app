import { Button, Card } from '@/components/ui';
import { colors } from '@/constants/theme';
import type { BookingRecoveryState } from '@/state/rideStore';
import React from 'react';
import { ActivityIndicator, Text, View } from 'react-native';

interface BookingRecoveryCardProps {
  /** 'verifying' or 'reconnecting' (the card isn't shown while idle). */
  state: Exclude<BookingRecoveryState, 'idle'>;
  service: 'taxi' | 'delivery';
  onRetry: () => void;
}

/**
 * Shown in place of the booking form while a booking this device recorded
 * is being checked with 2Go after a restart -- one flat surface, so the
 * customer never sees an empty form for a booking that still exists.
 */
export function BookingRecoveryCard({ state, service, onRetry }: BookingRecoveryCardProps) {
  const noun = service === 'delivery' ? 'delivery' : 'ride';
  const verifying = state === 'verifying';
  return (
    <View className="flex-1 justify-end px-5 pb-4" pointerEvents="box-none">
      <Card variant="default" padding="md" radius="2xl" pointerEvents="auto">
        <Text className="text-xs font-semibold text-secondary uppercase tracking-wider mb-1">
          {service === 'delivery' ? 'Your delivery' : 'Your ride'}
        </Text>
        <View className="flex-row items-center mb-1">
          {verifying && <ActivityIndicator size="small" color={colors.accent} className="mr-2" />}
          <Text className="text-base font-bold text-primary">
            {verifying ? `Restoring your ${noun}…` : 'Reconnecting…'}
          </Text>
        </View>
        <Text className={`text-sm text-secondary ${verifying ? '' : 'mb-4'}`}>
          {verifying
            ? `Checking the latest status of your ${noun} with 2Go.`
            : `Can't reach 2Go right now. Your ${noun} is kept and we'll keep retrying.`}
        </Text>
        {!verifying && (
          <Button variant="accent" fullWidth onPress={onRetry}>
            Try again
          </Button>
        )}
      </Card>
    </View>
  );
}
