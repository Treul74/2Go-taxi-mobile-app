import { useLocalSearchParams } from 'expo-router';
import { HelpTopicScreen } from '@/features/shared/help';

export default function HelpTopicPage() {
  const { topic } = useLocalSearchParams<{ topic: string }>();
  return <HelpTopicScreen topicId={topic ?? ''} />;
}
