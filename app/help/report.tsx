import { useLocalSearchParams } from 'expo-router';
import { ReportProblemScreen } from '@/features/shared/help';

export default function ReportProblemPage() {
  const { topic, orderId } = useLocalSearchParams<{ topic?: string; orderId?: string }>();
  return <ReportProblemScreen topic={topic} orderId={orderId} />;
}
