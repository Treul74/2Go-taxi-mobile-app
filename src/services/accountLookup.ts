/**
 * Pure helpers that turn a database query result into one of the four
 * outcomes the startup account check must tell apart. No app imports, so it
 * is unit-testable (see __tests__/accountLookup.test.ts).
 *
 *  - found         -> returns the row
 *  - not found     -> returns null (query succeeded, no row)
 *  - auth failure  -> throws AccountLookupError('auth')        (HTTP 401 / invalid token)
 *  - recoverable   -> throws AccountLookupError('unavailable') (network, timeout, 5xx, anything else)
 *
 * Only "not found" may ever be treated as "the account does not exist".
 */

export class AccountLookupError extends Error {
  public readonly kind: 'auth' | 'unavailable';
  public readonly cause: unknown;

  constructor(kind: 'auth' | 'unavailable', cause: unknown) {
    super(kind === 'auth' ? 'Account lookup was not authorised' : 'Account lookup failed');
    this.name = 'AccountLookupError';
    this.kind = kind;
    this.cause = cause;
  }
}

interface LookupResult<Row> {
  data: Row | null;
  error: { message?: string } | null;
  status?: number;
}

export function interpretLookup<Row>(result: LookupResult<Row>): Row | null {
  const { data, error, status } = result;
  if (error) {
    const isAuth = status === 401 || /token/i.test(error.message ?? '');
    throw new AccountLookupError(isAuth ? 'auth' : 'unavailable', error);
  }
  return data ?? null;
}
