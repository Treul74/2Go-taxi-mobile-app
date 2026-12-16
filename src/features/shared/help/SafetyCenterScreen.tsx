import React from 'react';
import { Alert, Linking, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Card } from '@/components/ui';
import { MenuList } from '@/features/shared/account/components';
import { EMERGENCY_NUMBERS, LEGAL_URLS } from '@/constants/support';
import { colors } from '@/constants/theme';
import { useUserStore } from '@/state';
import { SAFETY_TIPS } from './content';
import { BulletList, HelpScreenLayout, SectionLabel, openWebPage } from './components';

function callNumber(number: string) {
  Linking.openURL(`tel:${number}`).catch(() =>
    Alert.alert('Can’t place call', `Dial ${number} from your phone app.`),
  );
}

/** Emergency numbers, safety tips and safety reporting. */
export function SafetyCenterScreen() {
  const role = useUserStore((s) => s.role);
  const tips = role === 'driver' ? SAFETY_TIPS.drivers : SAFETY_TIPS.customers;

  return (
    <HelpScreenLayout title="Safety Center" subtitle="Your safety comes first">
      <SectionLabel>In an emergency</SectionLabel>
      <Card variant="outlined" padding="none" radius="xl">
        {EMERGENCY_NUMBERS.map((item, index) => (
          <Pressable
            key={item.id}
            onPress={() => callNumber(item.number)}
            className={`flex-row items-center px-4 py-4 active:bg-gray-50 ${index > 0 ? 'border-t border-gray-100' : ''}`}
            accessibilityRole="button"
            accessibilityLabel={`Call ${item.label}, ${item.number}`}
          >
            <View className="flex-1">
              <Text className="text-primary font-medium">{item.label}</Text>
              <Text className="text-secondary text-sm">Tap to call</Text>
            </View>
            <View className="flex-row items-center bg-accent rounded-full px-4 py-2">
              <Ionicons name="call" size={16} color={colors.white} />
              <Text className="text-white font-bold ml-2">{item.number}</Text>
            </View>
          </Pressable>
        ))}
      </Card>
      <Text className="text-secondary text-xs mt-2 px-1">
        Call emergency services first, then let us know so we can help.
      </Text>

      <SectionLabel>{role === 'driver' ? 'Safety tips for drivers' : 'Safety tips for your trip'}</SectionLabel>
      <BulletList items={tips} />

      <SectionLabel>Get help</SectionLabel>
      <MenuList
        items={[
          {
            id: 'report-safety',
            icon: 'alert-circle-outline',
            label: 'Report a safety issue',
            subtitle: 'Unsafe driving, harassment or threats',
            onPress: () => router.push({ pathname: '/help/report', params: { topic: 'safety' } }),
          },
          {
            id: 'guidelines',
            icon: 'people-outline',
            label: 'Community Guidelines',
            subtitle: 'How everyone is expected to behave',
            onPress: () => openWebPage(LEGAL_URLS.guidelines),
          },
        ]}
      />
    </HelpScreenLayout>
  );
}
