// Run with: node --test --experimental-strip-types src/lib/__tests__/authFetch.test.ts
// (plain node:test — no extra dependency; authFetch.ts is a pure module.)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAuthRefreshingFetch } from '../authFetch.ts';

const ANON = 'anon-key';
const API = 'https://example.test/api';

type Call = { url: string; token: string | null };

/** Fake server: `valid` is the only access token it accepts. */
function setup(opts: { validToken: string; refreshTo?: string | null; staleToken?: string; serverRejectsNew?: boolean }) {
  let valid = opts.validToken;
  let current: string | null = opts.staleToken ?? opts.validToken;
  const calls: Call[] = [];
  let refreshCalls = 0;
  let expired = 0;

  const baseFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? null;
    calls.push({ url: String(input), token });
    const ok = token === valid || token === ANON;
    return new Response(ok ? '{}' : '{"error":"Invalid token"}', { status: ok ? 200 : 401 });
  }) as typeof fetch;

  const refresh = async () => {
    refreshCalls++;
    await new Promise((r) => setTimeout(r, 10)); // lets concurrent callers overlap
    if (opts.refreshTo == null) return false;
    if (!opts.serverRejectsNew) valid = opts.refreshTo;
    current = opts.refreshTo;
    return true;
  };

  // Single-flight, like authStore.refreshSession.
  let inFlight: Promise<boolean> | null = null;
  const singleFlight = () => (inFlight ??= refresh().finally(() => (inFlight = null)));

  const fetchFn = createAuthRefreshingFetch({
    baseFetch,
    anonKey: ANON,
    getAccessToken: () => current,
    refresh: singleFlight,
    onSessionExpired: () => void expired++,
  });
  const get = (path: string, token: string) =>
    fetchFn(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });

  return { get, calls, stats: () => ({ refreshCalls, expired }) };
}

describe('createAuthRefreshingFetch', () => {
  it('passes a valid token straight through (no refresh)', async () => {
    const s = setup({ validToken: 'good', refreshTo: 'new' });
    const res = await s.get('/storage/buckets/driver-documents/upload-strategy', 'good');
    assert.equal(res.status, 200);
    assert.equal(s.calls.length, 1);
    assert.equal(s.stats().refreshCalls, 0);
  });

  it('refreshes once and replays with the new token after expiry', async () => {
    const s = setup({ validToken: 'new', staleToken: 'old', refreshTo: 'new' });
    const res = await s.get('/database/records/orders', 'old');
    assert.equal(res.status, 200);
    assert.deepEqual(s.calls.map((c) => c.token), ['old', 'new']);
    assert.equal(s.stats().refreshCalls, 1);
  });

  it('returns the 401 and reports session expiry when refresh fails (no loop)', async () => {
    const s = setup({ validToken: 'other', staleToken: 'old', refreshTo: null });
    const res = await s.get('/database/records/orders', 'old');
    assert.equal(res.status, 401);
    assert.equal(s.calls.length, 1); // never replayed
    assert.deepEqual(s.stats(), { refreshCalls: 1, expired: 1 });
  });

  it('does not loop when the replay is also rejected', async () => {
    const s = setup({ validToken: 'never', staleToken: 'old', refreshTo: 'new', serverRejectsNew: true });
    const res = await s.get('/database/records/orders', 'old');
    assert.equal(res.status, 401);
    assert.equal(s.calls.length, 2); // original + exactly one replay
    assert.equal(s.stats().refreshCalls, 1);
  });

  it('shares one refresh between simultaneous 401s', async () => {
    const s = setup({ validToken: 'new', staleToken: 'old', refreshTo: 'new' });
    const results = await Promise.all([
      s.get('/database/records/orders', 'old'),
      s.get('/storage/buckets/driver-documents/upload-strategy', 'old'),
      s.get('/database/records/drivers', 'old'),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    assert.equal(s.stats().refreshCalls, 1);
  });

  it('replays with the already-refreshed token without refreshing again', async () => {
    const s = setup({ validToken: 'new', staleToken: 'new', refreshTo: 'newer' });
    const res = await s.get('/database/records/orders', 'old'); // sent a stale token
    assert.equal(res.status, 200);
    assert.equal(s.stats().refreshCalls, 0);
  });

  it('never refreshes for auth endpoints or anon-key requests', async () => {
    const s = setup({ validToken: 'x', staleToken: 'old', refreshTo: 'new' });
    const auth = await s.get('/auth/sessions', 'bad');
    assert.equal(auth.status, 401);
    const anon = await s.get('/database/records/public', ANON);
    assert.equal(anon.status, 200);
    assert.equal(s.stats().refreshCalls, 0);
  });
});
