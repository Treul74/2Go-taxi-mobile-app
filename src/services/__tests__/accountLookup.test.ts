// Run with: node --test --experimental-strip-types src/services/__tests__/accountLookup.test.ts
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AccountLookupError, interpretLookup } from '../accountLookup.ts';

const row = { id: 'c1' };

function kindOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof AccountLookupError ? e.kind : `other:${String(e)}`;
  }
  return undefined;
}

describe('interpretLookup', () => {
  it('returns the row when the account is found', () => {
    assert.deepEqual(interpretLookup({ data: row, error: null, status: 200 }), row);
  });

  it('returns null ONLY when the query succeeded with no row (genuinely not found)', () => {
    assert.equal(interpretLookup({ data: null, error: null, status: 200 }), null);
  });

  it('throws kind "auth" for a 401', () => {
    assert.equal(kindOf(() => interpretLookup({ data: null, error: { message: 'x' }, status: 401 })), 'auth');
  });

  it('throws kind "auth" for an invalid-token message even without a status', () => {
    assert.equal(kindOf(() => interpretLookup({ data: null, error: { message: 'Invalid token' } })), 'auth');
  });

  it('throws "unavailable" for network failures (status 0) — never "not found"', () => {
    assert.equal(
      kindOf(() => interpretLookup({ data: null, error: { message: 'TypeError: Network request failed' }, status: 0 })),
      'unavailable'
    );
  });

  it('throws "unavailable" for 5xx and timeouts', () => {
    assert.equal(kindOf(() => interpretLookup({ data: null, error: { message: 'Bad gateway' }, status: 502 })), 'unavailable');
    assert.equal(kindOf(() => interpretLookup({ data: null, error: { message: 'timeout' }, status: 504 })), 'unavailable');
  });

  it('never returns null when an error is present, even if data is null', () => {
    assert.notEqual(kindOf(() => interpretLookup({ data: null, error: { message: 'boom' }, status: 500 })), undefined);
  });
});
