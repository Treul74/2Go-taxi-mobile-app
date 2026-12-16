import React, { useState } from 'react';
import { Alert, Text, TextInput, View } from 'react-native';
import { router } from 'expo-router';
import { Button, Card, Chip } from '@/components/ui';
import { colors } from '@/constants/theme';
import { createSupportTicket, type SupportCategory } from '@/services/support';
import { HELP_TOPICS, type HelpTopicId } from './content';
import { HelpScreenLayout, SectionLabel } from './components';

const SAFETY_ISSUES = [
  'Unsafe driving',
  'Harassment or threats',
  'Physical altercation',
  'Driver or customer was impaired',
  'Other safety concern',
];

const REPORT_USER_ISSUES = [
  'Offensive or abusive messages',
  'Harassment',
  'Spam or scam',
  'Asked to pay outside the app',
  'Something else',
];

interface ReportProblemScreenProps {
  /** A help topic id, or 'safety' / 'report_user'. */
  topic?: string;
  orderId?: string;
}

/** Sends a support ticket, optionally linked to a trip. */
export function ReportProblemScreen({ topic, orderId }: ReportProblemScreenProps) {
  const helpTopic = topic ? HELP_TOPICS[topic as HelpTopicId] : undefined;

  let category: SupportCategory = helpTopic?.category ?? 'other';
  let title = helpTopic ? `Report: ${helpTopic.title}` : 'Report a problem';
  let issueTypes = helpTopic?.issueTypes ?? ['Something else'];
  if (topic === 'safety') {
    category = 'safety';
    title = 'Report a safety issue';
    issueTypes = SAFETY_ISSUES;
  } else if (topic === 'report_user') {
    category = 'report_user';
    title = 'Report this person';
    issueTypes = REPORT_USER_ISSUES;
  }

  const [issue, setIssue] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);

  const canSend = !!issue && message.trim().length >= 10 && !sending;

  const handleSend = async () => {
    if (!canSend) return;
    setSending(true);
    const error = await createSupportTicket({ category, topic: issue, orderId: orderId ?? null, message });
    setSending(false);
    if (error) {
      Alert.alert('Couldn’t send report', 'Please check your connection and try again.');
      return;
    }
    Alert.alert(
      'Report sent',
      'Thanks for letting us know. Our team will review it and contact you by email or phone.',
      [{ text: 'OK', onPress: () => router.back() }],
    );
  };

  return (
    <HelpScreenLayout
      title={title}
      subtitle={orderId ? `About trip ${orderId.slice(0, 8).toUpperCase()}` : undefined}
    >
      {category === 'safety' || category === 'report_user' ? (
        <Text className="text-secondary text-sm mt-2">
          If you are in danger right now, call 999 first. Your report is confidential.
        </Text>
      ) : null}

      <SectionLabel>What happened?</SectionLabel>
      <View className="flex-row flex-wrap gap-2">
        {issueTypes.map((type) => (
          <Chip key={type} label={type} selected={issue === type} onPress={() => setIssue(type)} />
        ))}
      </View>

      <SectionLabel>Details</SectionLabel>
      <Card variant="outlined" padding="md" radius="xl">
        <TextInput
          value={message}
          onChangeText={setMessage}
          placeholder="Describe the problem, including the date, time and place if relevant."
          placeholderTextColor={colors.secondary}
          multiline
          maxLength={2000}
          textAlignVertical="top"
          className="text-primary text-base min-h-[140px]"
        />
      </Card>
      <Text className="text-secondary text-xs mt-2 px-1">{message.trim().length}/2000 · at least 10 characters</Text>

      <View className="mt-6">
        <Button variant="accent" fullWidth loading={sending} disabled={!canSend} onPress={handleSend}>
          Send report
        </Button>
      </View>
    </HelpScreenLayout>
  );
}
