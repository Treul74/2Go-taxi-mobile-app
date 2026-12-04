/**
 * Shared 401 handling for every InsForge request.
 *
 * Why this exists: the InsForge SDK only auto-refreshes an expired access
 * token when it is NOT in `isServerMode` (see `shouldRefreshAccessToken` in
 * @insforge/sdk). 2Go must use server/mobile mode (no cookie jar), so the SDK
 * never refreshes: once the short-lived access token minted at login/launch
 * expires, every database and storage call 401s with "Invalid token".
 *
 * `createAuthRefreshingFetch` is passed to `createClient({ fetch })`, so the
 * SDK's own HTTP layer goes through it. On a 401 for a user-token request it
 * refreshes the session ONCE (single-flight, owned by `refresh`) and replays
 * the request with the new token. It never loops: one replay, then the
 * response is returned as-is.
 *
 * Pure module (no React Native / store imports) so it is unit-testable.
 * Signed storage upload URLs are fetched with the global fetch by the SDK,
 * not through this wrapper, so the user's token is never attached to them.
 * Tokens and URLs are never logged here.
 */

export interface AuthFetchDeps {
  baseFetch: typeof fetch;
  /** Public anon key — requests authorised with it are not user sessions. */
  anonKey: string;
  /** The newest access token the app holds (null when signed out). */
  getAccessToken: () => string | null;
  /** Refreshes the session; must itself be single-flight. true = new token available. */
  refresh: () => Promise<boolean>;
  /** Called when a refresh could not recover the session. */
  onSessionExpired?: () => void;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return (input as Request).url;
}

export function createAuthRefreshingFetch(deps: AuthFetchDeps): typeof fetch {
  const replay = (input: RequestInfo | URL, init: RequestInit | undefined, token: string) => {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return deps.baseFetch(input, { ...init, headers });
  };

  return async (input, init) => {
    const response = await deps.baseFetch(input, init);
    if (response.status !== 401) return response;

    // Auth endpoints (sign-in, refresh, ...) report their own 401s.
    if (urlOf(input).includes('/api/auth/')) return response;
    // A Request object carries its own (possibly streamed) body — don't replay.
    if (typeof input !== 'string' && !(input instanceof URL)) return response;

    const sent = new Headers(init?.headers).get('authorization')?.replace(/^Bearer\s+/i, '') ?? null;
    if (!sent || sent === deps.anonKey) return response;

    // Another request may already have refreshed while this one was in flight.
    const current = deps.getAccessToken();
    if (current && current !== sent) return replay(input, init, current);

    const refreshed = await deps.refresh();
    const fresh = refreshed ? deps.getAccessToken() : null;
    if (!fresh) {
      deps.onSessionExpired?.();
      return response;
    }
    return replay(input, init, fresh);
  };
}
