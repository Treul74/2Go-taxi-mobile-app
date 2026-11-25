import { useAuthStore } from '@/state/authStore';
import { Redirect } from 'expo-router';

// Explicit entry route. Without it the router has no "/" to land on and falls
// back to an arbitrary screen in the (auth) group (e.g. the OTP screen).
export default function Index() {
  const authed = useAuthStore((state) => state.authed);
  const hasLoggedInBefore = useAuthStore((state) => state.hasLoggedInBefore);
  console.log('[TEMP-LOG] Index render', { authed, hasLoggedInBefore });

  if (authed) return <Redirect href="/(customer)/discover" />;
  if (!hasLoggedInBefore) return <Redirect href="/(auth)/welcome" />;
  return <Redirect href="/(auth)/auth" />;
}
