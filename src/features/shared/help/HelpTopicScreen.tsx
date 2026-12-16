import React from 'react';
import { Text } from 'react-native';
import { router } from 'expo-router';
import { MenuList } from '@/features/shared/account/components';
import { HELP_TOPICS, type HelpTopicId } from './content';
import { FaqList, HelpScreenLayout, SectionLabel } from './components';

/** FAQ + "Report a problem" for one help topic (ride, delivery, payment, account). */
export function HelpTopicScreen({ topicId }: { topicId: string }) {
  const topic = HELP_TOPICS[topicId as HelpTopicId];

  if (!topic) {
    return (
      <HelpScreenLayout title="Help">
        <Text className="text-secondary mt-4">This help topic isn’t available.</Text>
      </HelpScreenLayout>
    );
  }

  return (
    <HelpScreenLayout title={topic.title}>
      <SectionLabel>Common questions</SectionLabel>
      <FaqList faqs={topic.faqs} />

      <SectionLabel>Still need help?</SectionLabel>
      <MenuList
        items={[
          {
            id: 'report',
            icon: 'create-outline',
            label: 'Report a problem',
            subtitle: 'Tell us what happened and we’ll follow up',
            onPress: () => router.push({ pathname: '/help/report', params: { topic: topic.id } }),
          },
          {
            id: 'contact',
            icon: 'chatbubble-outline',
            label: 'Contact Support',
            subtitle: 'Email, call or WhatsApp our team',
            onPress: () => router.push('/help/contact'),
          },
        ]}
      />
    </HelpScreenLayout>
  );
}
