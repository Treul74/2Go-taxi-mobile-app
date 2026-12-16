import { refreshSessionAndSyncAccessToken, syncAuthAccessToken } from '@/lib/auth';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

// Set when the user taps Skip or Get Started on onboarding.
export const ONBOARDING_KEY = '@2go_onboarding_complete';
// Set only after a successful OTP verification — never anywhere else.
export const AUTH_KEY = '@2go_auth_token';
// InsForge mobile-flow refresh token, redeemed on launch to restore the
// session. Set alongside AUTH_KEY, cleared only on explicit Sign Out.
const REFRESH_TOKEN_KEY = '@2go_refresh_token';

interface AuthState {
    hydrated: boolean;
    // Bookkeeping only — set on Skip/Get Started, not used to gate startup routing.
    onboardingComplete: boolean;
    // Snapshot of "AUTH_KEY existed at launch", taken once at hydrate. Decides
    // whether onboarding is skipped at startup (Rule 1 / Rule 2).
    hasLoggedInBefore: boolean;
    // Live, current-session login state. Restored at hydrate by redeeming the
    // stored refresh token against InsForge, so a returning user with a valid
    // session lands straight in the main app instead of Login.
    authed: boolean;
    // auth.users id of the current session, captured directly from the
    // signInWithPassword/verifyEmail/signUp/refreshSession response bodies.
    // Do NOT source this from insforge.auth.getCurrentUser() — in
    // isServerMode (mobile) the SDK never populates its internal
    // tokenManager on sign-in/refresh, so getCurrentUser() silently returns
    // a null user even for a valid session.
    authUserId: string | null;
    // True once the signed-in user's customers/drivers rows are loaded and
    // verified (set by app/_layout.tsx). Protected routes and the post-login
    // redirect wait for this, so nothing navigates on a half-loaded session.
    sessionReady: boolean;
    setSessionReady: (ready: boolean) => void;
    hydrate: () => Promise<void>;
    completeOnboarding: () => Promise<void>;
    setAuthed: (authed: boolean, refreshToken?: string, userId?: string) => Promise<void>;
    resetOnboarding: () => Promise<void>;
    // Redeems the stored refresh token again to mint a fresh access token,
    // for the access-token-expired-mid-session case (hydrate() only runs
    // once, at launch — a long trip can easily outlast the access token's
    // TTL, e.g. the driver-rating/customer-rating submission at trip end).
    // Returns whether the session is still valid.
    refreshSession: () => Promise<boolean>;
}

// One refresh at a time: concurrent 401s share this promise, so a rotating
// refresh token is never redeemed twice in parallel.
let refreshInFlight: Promise<boolean> | null = null;

// Set only when the server REJECTED the refresh token (not on logout, not on
// a network failure), so the "session expired" notice is shown exactly then.
let sessionRejected = false;
/**
 * True only when the auth server answered and refused the refresh token
 * (400/401/403). Network failures (status 0), timeouts (408) and server
 * errors (5xx) are not a verdict on the session and must never sign out.
 */
function isRefreshRejected(error: unknown): boolean {
    const status = (error as { statusCode?: number } | null)?.statusCode;
    return status === 400 || status === 401 || status === 403;
}

export function consumeSessionRejected(): boolean {
    const was = sessionRejected;
    sessionRejected = false;
    return was;
}

export const useAuthStore = create<AuthState>((set, get) => ({
    hydrated: false,
    onboardingComplete: false,
    hasLoggedInBefore: false,
    authed: false,
    authUserId: null,
    sessionReady: false,
    setSessionReady: (ready) =>
        set((state) => (state.sessionReady === ready ? state : { sessionReady: ready })),

    hydrate: async () => {
        const [onboarding, auth, storedRefreshToken] = await Promise.all([
            AsyncStorage.getItem(ONBOARDING_KEY),
            AsyncStorage.getItem(AUTH_KEY),
            AsyncStorage.getItem(REFRESH_TOKEN_KEY),
        ]);

        let authed = false;
        let authUserId: string | null = null;
        if (storedRefreshToken) {
            const { data, error } = await refreshSessionAndSyncAccessToken(storedRefreshToken);
            if (!error && data?.user?.id) {
                authed = true;
                authUserId = data.user.id;
                // Mobile mode may rotate the refresh token — persist the latest one.
                if (data.refreshToken) {
                    await AsyncStorage.setItem(REFRESH_TOKEN_KEY, data.refreshToken);
                }
            } else if (!error || isRefreshRejected(error)) {
                // The server rejected the stored token (expired/revoked), or
                // answered without a usable user id — clear it so we don't
                // restore a half-authenticated session.
                await AsyncStorage.multiRemove([AUTH_KEY, REFRESH_TOKEN_KEY]);
            } else {
                // No answer (offline, timeout, server error): that says nothing
                // about the session, so it is kept. The user stays signed in
                // with the session still to be renewed (authUserId null);
                // app/_layout.tsx renews it via refreshSession() before loading
                // the account, behind its reconnecting overlay, and only a real
                // rejection there signs the user out.
                authed = true;
            }
        }

        set({
            onboardingComplete: !!onboarding,
            hasLoggedInBefore: !!auth,
            authed,
            authUserId,
            hydrated: true,
        });
    },

    completeOnboarding: async () => {
        await AsyncStorage.setItem(ONBOARDING_KEY, 'true');
        set({ onboardingComplete: true });
    },

    setAuthed: async (authed, refreshToken, userId) => {
        if (authed) {
            const writes = [AsyncStorage.setItem(AUTH_KEY, 'true')];
            if (refreshToken) {
                writes.push(AsyncStorage.setItem(REFRESH_TOKEN_KEY, refreshToken));
            }
            await Promise.all(writes);
            set({ authed: true, hasLoggedInBefore: true, authUserId: userId ?? null });
        } else {
            await AsyncStorage.multiRemove([AUTH_KEY, REFRESH_TOKEN_KEY]);
            // Also drop the in-memory access token so nothing can replay the
            // previous user's token after logout.
            syncAuthAccessToken(null);
            set({ authed: false, authUserId: null, sessionReady: false });
        }
    },

    // Dev-only testing affordance — clears both flags so the first-launch
    // (onboarding) flow can be retested without reinstalling the app.
    resetOnboarding: async () => {
        await AsyncStorage.multiRemove([ONBOARDING_KEY, AUTH_KEY, REFRESH_TOKEN_KEY]);
        set({ onboardingComplete: false, hasLoggedInBefore: false, authed: false, authUserId: null, sessionReady: false });
    },

    refreshSession: () => {
        if (!refreshInFlight) {
            refreshInFlight = (async () => {
                const storedRefreshToken = await AsyncStorage.getItem(REFRESH_TOKEN_KEY);
                if (!storedRefreshToken) {
                    // Signed in with no way to renew (e.g. storage cleared) —
                    // the session is unusable, so end it instead of leaving
                    // the app "authenticated" with a dead token. After a
                    // logout authed is already false and this is a no-op.
                    if (get().authed) {
                        await AsyncStorage.multiRemove([AUTH_KEY, REFRESH_TOKEN_KEY]);
                        syncAuthAccessToken(null);
                        set({ authed: false, authUserId: null, sessionReady: false });
                    }
                    return false;
                }

                const { data, error } = await refreshSessionAndSyncAccessToken(storedRefreshToken);
                if (error || !data?.user?.id) {
                    // Only a server rejection (token revoked/expired) ends the
                    // session. A network failure keeps it so the user can retry.
                    if (isRefreshRejected(error)) {
                        await AsyncStorage.multiRemove([AUTH_KEY, REFRESH_TOKEN_KEY]);
                        syncAuthAccessToken(null);
                        sessionRejected = true;
                        set({ authed: false, authUserId: null, sessionReady: false });
                    }
                    return false;
                }

                if (data.refreshToken) {
                    await AsyncStorage.setItem(REFRESH_TOKEN_KEY, data.refreshToken);
                }
                set({ authed: true, authUserId: data.user.id });
                return true;
            })().finally(() => {
                refreshInFlight = null;
            });
        }
        return refreshInFlight;
    },
}));
