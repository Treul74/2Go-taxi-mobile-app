import { colors } from '@/constants/theme';
import { useLocationAccess, type LocationAccessState } from '@/hooks/useLocationAccess';
import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Button } from './Button';

type BannerCopy = { title: string; body: string; action: string };

const COPY: Record<Exclude<LocationAccessState, 'checking' | 'ok'>, BannerCopy> = {
  'needs-permission': {
    title: 'Location access needed',
    body: 'Allow location to set your pickup and find nearby drivers.',
    action: 'Allow',
  },
  blocked: {
    title: 'Location is off for 2Go',
    body: 'Turn it on in Settings > Permissions > Location.',
    action: 'Settings',
  },
  'services-off': {
    title: 'Turn on device location',
    body: "Your phone's location is switched off.",
    action: 'Turn on',
  },
  imprecise: {
    title: 'Precise location is off',
    body: 'Drivers need precise location to get requests.',
    action: 'Settings',
  },
};

/**
 * App-wide location access banner. Rendered once, above the app's screens
 * (see app/_layout.tsx), in normal layout flow — screens below it get their
 * own safe area, so it never covers headers, back buttons or map controls.
 * One flat surface: icon, two lines of text, one action.
 */
export function LocationPermissionBanner({ enabled }: { enabled: boolean }) {
  const insets = useSafeAreaInsets();
  const { state, resolve, resolving } = useLocationAccess(enabled);

  if (!enabled || state === 'checking' || state === 'ok') return null;
  const copy = COPY[state];

  return (
    <View
      accessibilityRole="alert"
      className="bg-white rounded-b-3xl shadow-card z-30 px-4 pb-3 flex-row items-center gap-3"
      style={{ paddingTop: insets.top + 12 }}
    >
      <Ionicons name="location" size={22} color={colors.accent} />
      <View className="flex-1">
        <Text className="text-primary text-sm font-semibold" numberOfLines={1}>
          {copy.title}
        </Text>
        <Text className="text-secondary text-xs mt-0.5" numberOfLines={1}>
          {copy.body}
        </Text>
      </View>
      <Button variant="accent" size="sm" loading={resolving} onPress={resolve}>
        {copy.action}
      </Button>
    </View>
  );
}
