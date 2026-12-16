import React, { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Chip } from '@/components/ui';
import { ACCOUNT_DELETION_GRACE_DAYS, LEGAL_URLS } from '@/constants/support';
import { colors } from '@/constants/theme';
import { signOutAndResetApp } from '@/features/shared/account/signOut';
import { requestAccountDeletion } from '@/services/support';
import { BulletList, HelpScreenLayout, SectionLabel, openWebPage } from './components';

const REASONS = [
  'I don’t use 2Go anymore',
  'I have another account',
  'Privacy concerns',
  'Bad experience',
  'Other',
];

const WHAT_HAPPENS = [
  `Your account will be permanently deleted in ${ACCOUNT_DELETION_GRACE_DAYS} days.`,
  `Changed your mind? Just sign in again within ${ACCOUNT_DELETION_GRACE_DAYS} days and the deletion is cancelled.`,
  'We delete your profile, phone number, email, saved places, ratings, chat messages and any driver documents and photos.',
  'Records of completed trips and payments are kept without your name or contact details, as required by law.',
  'You will be signed out now. A ride or delivery in progress must be finished first.',
];

function formatDate(date: Date) {
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** In-app account deletion (App Store 5.1.1(v) / Google Play requirement). */
export function DeleteAccountScreen() {
  const [reason, setReason] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const performDeletion = async () => {
    setDeleting(true);
    const { data: scheduledFor, error } = await requestAccountDeletion(reason);
    if (error) {
      setDeleting(false);
      Alert.alert('Couldn’t delete account', error);
      return;
    }
    await signOutAndResetApp();
    router.replace('/auth');
    const when = scheduledFor ? formatDate(scheduledFor) : `in ${ACCOUNT_DELETION_GRACE_DAYS} days`;
    Alert.alert(
      'Account deletion scheduled',
      `Your account will be permanently deleted on ${when}. Sign in before then if you want to keep it.`,
    );
  };

  const confirm = () => {
    Alert.alert(
      'Delete your account?',
      `Your account will be permanently deleted after ${ACCOUNT_DELETION_GRACE_DAYS} days unless you sign in again.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete account', style: 'destructive', onPress: performDeletion },
      ],
    );
  };

  return (
    <HelpScreenLayout title="Delete Account">
      <SectionLabel>What happens</SectionLabel>
      <BulletList items={WHAT_HAPPENS} />

      <SectionLabel>Why are you leaving? (optional)</SectionLabel>
      <View className="flex-row flex-wrap gap-2">
        {REASONS.map((r) => (
          <Chip key={r} label={r} selected={reason === r} onPress={() => setReason(reason === r ? null : r)} />
        ))}
      </View>

      <Pressable
        onPress={confirm}
        disabled={deleting}
        className="mt-8 bg-error rounded-full py-4 items-center active:opacity-80"
        accessibilityRole="button"
      >
        {deleting ? (
          <ActivityIndicator color={colors.white} />
        ) : (
          <Text className="text-white font-bold text-base">Delete my account</Text>
        )}
      </Pressable>

      <Text className="text-secondary text-xs text-center mt-4 px-2">
        You can also request deletion on our website.{' '}
        <Text className="text-accent" onPress={() => openWebPage(LEGAL_URLS.deleteAccount)}>
          Open deletion page
        </Text>
      </Text>
    </HelpScreenLayout>
  );
}
