import { useAuthStore } from '@/state/authStore';
import { useUserStore } from '@/state/userStore';
import { Redirect } from 'expo-router';

// The single owner of "where does the user land" — login, signup, OTP, logout
// and cold-start restore all route here (router.replace('/')) rather than
// picking a destination themselves, so redirects can never compete.
//
// It renders nothing until the session is hydrated and, for a signed-in user,
// until app/_layout.tsx has loaded and verified their accounts (sessionReady),
// so the role used below is always the real one.
export default function Index() {
  const hydrated = useAuthStore((state) => state.hydrated);
  const authed = useAuthStore((state) => state.authed);
  const sessionReady = useAuthStore((state) => state.sessionReady);
  const hasLoggedInBefore = useAuthStore((state) => state.hasLoggedInBefore);
  const role = useUserStore((state) => state.role);
  const driverStatus = useUserStore((state) => state.driverAccount?.accountStatus);

  if (!hydrated) return null;

  if (authed) {
    if (!sessionReady) return null;
    // A restored driver session lands on the driver tabs; everyone else on
    // the customer 'Where to?' screen.
    const canAccessDriverMode = role === 'driver' && driverStatus === 'approved';
    return <Redirect href={canAccessDriverMode ? '/(driver)/(tabs)' : '/(customer)/discover'} />;
  }

  return <Redirect href={hasLoggedInBefore ? '/(auth)/auth' : '/(auth)/welcome'} />;
}
