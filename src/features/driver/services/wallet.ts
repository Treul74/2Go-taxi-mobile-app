import { insforge } from '@/lib/insforge';

/**
 * Driver wallet reads against InsForge.
 *
 * "Available balance" is the driver's prepaid service-credit balance
 * (drivers.service_credit_balance) -- what the server charges service fees
 * against, never the driver's trip earnings or cash in hand (Report 45).
 * The minimum balance required to accept rides is read from the backend's
 * own get_minimum_service_credit_balance() RPC, never hardcoded here, so a
 * future backend change to the minimum shows up without an app release.
 *
 * "Earnings" (today/week/calendar/recent transactions) come straight from
 * completed orders' fare_amount -- the passenger's fare, which by the
 * platform's financial rule always equals the driver's trip earnings. This
 * deliberately does not read drivers.total_earnings or
 * orders.driver_earnings: handle_order_completion() currently (still, as of
 * this report) computes driver_earnings as fare_amount minus the service
 * fee, which the correction in migrations/20261211120000_driver-earnings-equal-fare.sql
 * has not yet been deployed to fix. Reading fare_amount directly is correct
 * regardless of whether that migration is applied, since fare_amount itself
 * is never touched by the service fee.
 */

/** Zambia (Africa/Lusaka) is UTC+2 year-round with no DST -- same fixed-offset approach as src/lib/fareSurcharge.ts. */
const ZAMBIA_UTC_OFFSET_MS = 2 * 60 * 60 * 1000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** The Lusaka-local calendar date (YYYY-MM-DD) a UTC instant falls on. */
export function lusakaDateKey(utc: Date): string {
  const l = new Date(utc.getTime() + ZAMBIA_UTC_OFFSET_MS);
  return `${l.getUTCFullYear()}-${pad2(l.getUTCMonth() + 1)}-${pad2(l.getUTCDate())}`;
}

/** Today's Lusaka-local calendar date as a YYYY-MM-DD key. */
export function lusakaTodayKey(): string {
  return lusakaDateKey(new Date());
}

/** The Lusaka-local calendar date `daysAgo` days before today, as a YYYY-MM-DD key. */
export function lusakaDateKeyDaysAgo(daysAgo: number): string {
  const l = new Date(Date.now() + ZAMBIA_UTC_OFFSET_MS);
  const pureDay = new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() - daysAgo));
  return `${pureDay.getUTCFullYear()}-${pad2(pureDay.getUTCMonth() + 1)}-${pad2(pureDay.getUTCDate())}`;
}

/** The start (Sunday) of the current Lusaka-local calendar week, as a YYYY-MM-DD key. */
export function lusakaWeekStartKey(): string {
  const l = new Date(Date.now() + ZAMBIA_UTC_OFFSET_MS);
  return lusakaDateKeyDaysAgo(l.getUTCDay());
}

/** The UTC instant of Lusaka-local midnight for a YYYY-MM-DD key -- used as a `completed_at >=` query bound. */
function lusakaMidnightUtcIso(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - ZAMBIA_UTC_OFFSET_MS).toISOString();
}

/** Weekday label + day-of-month for a YYYY-MM-DD key, read back via a fixed UTC date so no device timezone can shift it. */
export function lusakaDateKeyToDisplay(dateKey: string): { dayLabel: string; dayNum: number } {
  const [y, m, d] = dateKey.split('-').map(Number);
  const pure = new Date(Date.UTC(y, m - 1, d));
  return {
    dayLabel: pure.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
    dayNum: d,
  };
}

export interface CompletedTripRow {
  id: string;
  fare_amount: number | string;
  dropoff_address: string | null;
  completed_at: string;
}

export interface DriverWalletData {
  serviceCreditBalance: number;
  minimumBalance: number;
  /** Completed trips with completed_at within the last 7 Lusaka-local calendar days, newest first. */
  completedTrips: CompletedTripRow[];
}

/** The logged-in driver's service credits, minimum balance, and the last 7 days of completed-trip earnings. */
export async function fetchDriverWallet(): Promise<DriverWalletData | null> {
  const { data: authData, error: authError } = await insforge.auth.getCurrentUser();
  if (authError || !authData?.user?.id) return null;

  const { data: driver, error: driverError } = await insforge.database
    .from('drivers')
    .select('id, service_credit_balance')
    .eq('auth_id', authData.user.id)
    .maybeSingle<{ id: string; service_credit_balance: number | string }>();

  if (driverError || !driver) return null;

  const sinceIso = lusakaMidnightUtcIso(lusakaDateKeyDaysAgo(6));

  const [minimumResult, tripsResult] = await Promise.all([
    insforge.database.rpc('get_minimum_service_credit_balance'),
    insforge.database
      .from('orders')
      .select('id, fare_amount, dropoff_address, completed_at')
      .eq('driver_id', driver.id)
      .eq('status', 'completed')
      .gte('completed_at', sinceIso)
      .order('completed_at', { ascending: false })
      .returns<CompletedTripRow[]>(),
  ]);

  return {
    serviceCreditBalance: Number(driver.service_credit_balance) || 0,
    minimumBalance: Number(minimumResult.data) || 0,
    completedTrips: tripsResult.error || !tripsResult.data ? [] : tripsResult.data,
  };
}
