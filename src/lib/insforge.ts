import '@/lib/polyfills'; // must stay first: TextEncoder/TextDecoder before any fetch
import { createClient } from '@insforge/sdk';
import { Alert } from 'react-native';
import { createAuthRefreshingFetch } from '@/lib/authFetch';
import { devLoggingFetch, logFetchRuntime, probePlainFetch } from '@/lib/devFetchDiagnostics';

const INSFORGE_URL = process.env.EXPO_PUBLIC_INSFORGE_URL!;
const INSFORGE_ANON_KEY = process.env.EXPO_PUBLIC_INSFORGE_ANON_KEY!;

const missingEnv = [
  !INSFORGE_URL && 'EXPO_PUBLIC_INSFORGE_URL',
  !INSFORGE_ANON_KEY && 'EXPO_PUBLIC_INSFORGE_ANON_KEY',
].filter(Boolean);

if (missingEnv.length > 0) {
  throw new Error(
    `Missing InsForge environment variable(s): ${missingEnv.join(', ')}. ` +
      'Set them in .env for local runs, or in the matching EAS environment ' +
      '(development / preview / production) for EAS builds.'
  );
}

// TEMP dev-only: log the original fetch exception the SDK would otherwise wrap.
if (__DEV__) {
  logFetchRuntime();
  void probePlainFetch();
}

// The SDK does not refresh expired access tokens in server (mobile) mode, so
// every request goes through this wrapper, which refreshes once on a 401 and
// replays the request. Stores/auth are required lazily: they import this file.
let sessionExpiredAlertShown = false;
const authRefreshingFetch = createAuthRefreshingFetch({
  baseFetch: __DEV__ ? devLoggingFetch : (input, init) => globalThis.fetch(input, init),
  anonKey: INSFORGE_ANON_KEY,
  getAccessToken: () => require('@/lib/auth').getCurrentAccessToken(),
  refresh: () => require('@/state/authStore').useAuthStore.getState().refreshSession(),
  onSessionExpired: () => {
    // Only when the server rejected the refresh token — not after a normal
    // logout (late in-flight requests) and not on a network failure.
    if (!require('@/state/authStore').consumeSessionRejected() || sessionExpiredAlertShown) return;
    sessionExpiredAlertShown = true;
    Alert.alert('Session expired', 'Please sign in again to continue.', [
      { text: 'OK', onPress: () => { sessionExpiredAlertShown = false; } },
    ]);
  },
});

export const insforge = createClient({
  fetch: authRefreshingFetch,
  baseUrl: INSFORGE_URL.replace(/\/+$/, ''),
  anonKey: INSFORGE_ANON_KEY,
  // React Native has no httpOnly cookie jar, so the browser session flow
  // can't work here. Mobile mode makes auth endpoints return `refreshToken`
  // in the response body instead, which authStore persists to AsyncStorage
  // and redeems via `auth.refreshSession()` on launch.
  isServerMode: true,
});
