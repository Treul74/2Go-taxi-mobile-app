import '@/lib/polyfills'; // must stay first: TextEncoder/TextDecoder before any fetch
import { FareReceiptModal } from '@/features/customer/trip';
import { insforge } from '@/lib/insforge';
import { NavigationProvider } from '@/navigation/NavigationEngine/providers/NavigationProvider';
import { useAuthStore } from '@/state/authStore';
import { AccountsLoadError, useUserStore } from '@/state/userStore';
import { cancelPendingAccountDeletion } from '@/services/support';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { LocationPermissionBanner } from '@/components/ui/LocationPermissionBanner';
import { ActivityIndicator, Alert, Platform, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import '../global.css';

SplashScreen.preventAutoHideAsync();

// Captured at module load (cold launch) so the minimum splash display time
// below is measured from app start, not from RootLayout's first render.
const splashStartTime = Date.now();
const MIN_SPLASH_MS = 2500;
// Automatic account-check retries (2s, 4s, 8s, 15s) before waiting for "Try again".
const MAX_AUTO_RETRIES = 4;

export default function RootLayout() {
  const hydrated = useAuthStore((state) => state.hydrated);
  const hasLoggedInBefore = useAuthStore((state) => state.hasLoggedInBefore);
  const authed = useAuthStore((state) => state.authed);
  const hydrate = useAuthStore((state) => state.hydrate);
  const setAuthed = useAuthStore((state) => state.setAuthed);
  const sessionReady = useAuthStore((state) => state.sessionReady);
  const setSessionReady = useAuthStore((state) => state.setSessionReady);

  // A restored/valid session only proves the refresh token is still good —
  // it says nothing about whether the customers row behind it still exists
  // or is still active. 'idle'/'checking' hold the app on the spinner so a
  // deleted or suspended account can never flash the protected stack before
  // being signed back out.
  const [sessionCheck, setSessionCheck] = useState<'idle' | 'checking' | 'ok' | 'retry'>('idle');
  const [retryingAccountLoad, setRetryingAccountLoad] = useState(false);
  const [checkNonce, setCheckNonce] = useState(0);
  const autoRetryCount = useRef(0);

  useEffect(() => {
    if (Platform.OS === 'android') {
      SystemUI.setBackgroundColorAsync('#FFFFFF');
    }
  }, []);

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (!hydrated || !authed) {
      setSessionCheck('idle');
      setRetryingAccountLoad(false);
      setCheckNonce(0);
      autoRetryCount.current = 0;
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // First pass shows the plain spinner; later passes (auto or manual retry)
    // keep the 'retry' state and just flag that an attempt is running.
    if (checkNonce === 0) setSessionCheck('checking');
    else setRetryingAccountLoad(true);

    const signOutLocally = async () => {
      await insforge.auth.signOut();
      insforge.setAccessToken(null);
      await setAuthed(false);
    };

    (async () => {
      // Also re-fetches the drivers row and demotes role 'driver' -> 'passenger'
      // when it's no longer 'approved' (see userStore.loadAccounts).
      try {
        // Launched without a network: hydrate() kept the session but couldn't
        // renew it (no access token, no user id). Renew it first — account
        // lookups without a token would read as "no account" and sign the
        // user out. A rejection here signs out (refreshSession flips
        // `authed`, which re-runs this effect); no answer joins the normal
        // reconnecting/retry path below.
        if (!useAuthStore.getState().authUserId) {
          const renewed = await useAuthStore.getState().refreshSession();
          if (cancelled || !useAuthStore.getState().authed) return;
          if (!renewed) throw new AccountsLoadError(new Error('Session renewal pending'), 'customer-account');
        }
        await useUserStore.getState().loadAccounts();
      } catch (err) {
        if (cancelled) return;
        if (err instanceof AccountsLoadError) {
          if (err.kind === 'customer-account') {
            // The customer lookup FAILED (network, server error or an auth
            // rejection) — that says nothing about whether the account
            // exists, so the session is kept. Expired sessions are handled
            // by the shared refresh (lib/authFetch.ts), which signs the user
            // out itself when the refresh token is rejected; that flips
            // `authed` and re-runs this effect. Otherwise retry with backoff
            // (a few automatic tries, then the user's "Try again" button).
            setRetryingAccountLoad(false);
            setSessionCheck('retry');
            if (autoRetryCount.current < MAX_AUTO_RETRIES) {
              const delay = Math.min(2000 * 2 ** autoRetryCount.current, 15000);
              autoRetryCount.current += 1;
              retryTimer = setTimeout(() => setCheckNonce((n) => n + 1), delay);
            }
          } else {
            // Only the driver lookup failed: keep the previous driver data
            // (see loadAccounts) and let the customer in.
            setRetryingAccountLoad(false);
            setSessionCheck('ok');
          }
          return;
        }
        // Unknown errors fall through so they can be observed during
        // development — but still ensure the startup doesn't hang.
        console.error(err);
        setRetryingAccountLoad(false);
        setSessionCheck('ok');
        return;
      }

      if (cancelled) return;

      const { customerAccount } = useUserStore.getState();

      if (!customerAccount) {
        // The customer lookup SUCCEEDED and returned no row for this auth_id —
        // the account was genuinely deleted.
        await signOutLocally();
        return;
      }

      if (customerAccount.accountStatus === 'suspended' || customerAccount.accountStatus === 'deleted') {
        await signOutLocally();
        if (!cancelled) {
          Alert.alert('Account Suspended', 'Your account has been suspended. Contact support.');
        }
        return;
      }

      autoRetryCount.current = 0;
      setRetryingAccountLoad(false);
      setSessionCheck('ok');

      // Signing back in during the 14-day grace period cancels a pending
      // account deletion (see request_account_deletion()).
      cancelPendingAccountDeletion()
        .then((wasCancelled) => {
          if (wasCancelled) {
            Alert.alert('Welcome back', 'Your account deletion has been cancelled. Your account stays active.');
          }
        })
        .catch(() => {});
    })();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [hydrated, authed, checkNonce, setAuthed]);

  const handleManualRetry = () => {
    autoRetryCount.current = 0;
    setCheckNonce((n) => n + 1);
  };

  // Mirror the local check result into the store so the route guards below
  // and app/index.tsx (the single post-login redirect owner) can read it.
  useEffect(() => {
    setSessionReady(sessionCheck === 'ok');
  }, [sessionCheck, setSessionReady]);

  // Account details are loaded and verified (or there is no session at all).
  const appReady = hydrated && (!authed || sessionReady);

  // Keeps the native splash on screen for at least MIN_SPLASH_MS from cold
  // launch, once startup (session check, AsyncStorage hydration) finishes.
  // Guarded so it only ever fires once per app start.
  const splashHiddenRef = useRef(false);
  useEffect(() => {
    if (!appReady || splashHiddenRef.current) return;
    splashHiddenRef.current = true;

    const elapsed = Date.now() - splashStartTime;
    const remaining = Math.max(0, MIN_SPLASH_MS - elapsed);

    (async () => {
      await new Promise((resolve) => setTimeout(resolve, remaining));
      try {
        await SplashScreen.hideAsync();
      } catch {
        // Fast Refresh (or web, which has no native splash) can re-run this
        // effect after the splash for the current view controller was
        // already hidden — safe to ignore, the desired end state already holds.
      }
    })();
  }, [appReady]);

  // NOTE on navigation ownership: this layout never calls router.replace.
  // The <Stack> stays mounted for the whole session (unmounting it while the
  // session check ran is what produced the "Maximum update depth" loop), and
  // app/index.tsx is the only place that decides where an authenticated or
  // unauthenticated user lands — see that file.
  const showSessionOverlay = hydrated && authed && !sessionReady;

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <NavigationProvider>
        <SafeAreaProvider>
          <StatusBar style="dark" />
          {/* Location banner sits in layout flow above every screen; the
              nested SafeAreaProvider re-measures insets for the screens
              below it, so headers, back buttons and map controls move down
              with it instead of being covered. */}
          <View className="flex-1">
          <LocationPermissionBanner enabled={appReady && authed} />
          <SafeAreaProvider>
          {hydrated ? (
            <Stack
              screenOptions={{
                headerShown: false,
                contentStyle: { backgroundColor: '#E7F1F9' },
              }}
            >
              {/* Rule 1: no AUTH_KEY yet — always show onboarding first */}
              <Stack.Protected guard={!hasLoggedInBefore}>
                <Stack.Screen name="(auth)/welcome" options={{ headerShown: false }} />
              </Stack.Protected>

              {/* Rule 2 + normal login/signup/otp flow — reachable whenever the
                  current session hasn't authenticated yet, whether that's a
                  brand-new user coming from onboarding or a returning user
                  (AUTH_KEY exists) landing straight here, skipping onboarding */}
              <Stack.Protected guard={!authed}>
                <Stack.Screen name="(auth)/auth" options={{ headerShown: false }} />
                <Stack.Screen name="(auth)/signup" options={{ headerShown: false }} />
                <Stack.Screen name="(auth)/otp" options={{ headerShown: false }} />
                <Stack.Screen name="(auth)/forgot-password" options={{ headerShown: false }} />
              </Stack.Protected>

              {/* Main app — only once signed in AND the account check passed. */}
              <Stack.Protected guard={authed && sessionReady}>
                <Stack.Screen name="(customer)" options={{ headerShown: false }} />
                <Stack.Screen name="(driver)" options={{ headerShown: false }} />
                <Stack.Screen name="help" options={{ headerShown: false }} />
                <Stack.Screen
                  name="rating/driver"
                  options={{
                    headerShown: false,
                    gestureEnabled: false,
                  }}
                />

                <Stack.Screen
                  name="chat/[id]"
                  options={{
                    presentation: 'card',
                    headerShown: true,
                    headerTitle: 'Chat',
                    headerTintColor: '#26344F',
                    headerStyle: { backgroundColor: '#E7F1F9' },
                  }}
                />
              </Stack.Protected>
            </Stack>
          ) : (
            <View className="flex-1 items-center justify-center bg-background" />
          )}
          </SafeAreaProvider>
          </View>

          {/* Covers the (unguarded, empty) index route while the account
              check runs, so a deleted/suspended account never flashes the app. */}
          {showSessionOverlay && (
            <View
              pointerEvents="auto"
              className="items-center justify-center bg-background"
              style={StyleSheet.absoluteFill}
            >
              <ActivityIndicator size="large" color="#FE5035" />
              {(sessionCheck === 'retry' || retryingAccountLoad) && (
                <Text className="text-primary mt-4 px-6 text-center">
                  We’re reconnecting your account details. Please wait a moment.
                </Text>
              )}
              {sessionCheck === 'retry' && !retryingAccountLoad && (
                <View className="mt-4 px-6">
                  <Button onPress={handleManualRetry}>Try again</Button>
                </View>
              )}
            </View>
          )}
          {appReady && authed && <FareReceiptModal />}
        </SafeAreaProvider>
      </NavigationProvider>
    </GestureHandlerRootView>
  );
}
