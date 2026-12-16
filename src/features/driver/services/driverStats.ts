import { insforge } from '@/lib/insforge';

/**
 * Driver performance reads against InsForge (Report 45).
 *
 * Average rating reuses drivers.rating / drivers.total_ratings -- the
 * running lifetime average handle_new_rating() already maintains on every
 * rating insert (see backend/db/baseline/20261209_2go-remake-public-schema.sql).
 * This never re-aggregates the ratings table itself.
 *
 * Acceptance rate is computed from this driver's own dispatch_offers rows:
 * accepted / (accepted + declined + expired). 'cancelled' offers are
 * excluded -- that status means the offer was closed for a reason that was
 * never the driver's to respond to (the order was reassigned, went
 * unavailable, or the driver went offline), not a rejection, so counting it
 * against the driver would be wrong. 'expired' (no response within the
 * offer window) does count against the driver, same as a decline.
 */

interface DriverRatingRow {
  id: string;
  rating: number | string | null;
  total_ratings: number | null;
}

interface DispatchOfferStatusRow {
  status: 'accepted' | 'declined' | 'expired' | 'cancelled' | 'offered';
}

/** Most recent eligible dispatch offers read per driver -- bounds the query for a long-lived account without materially affecting the computed rate. */
const ACCEPTANCE_RATE_OFFER_LIMIT = 1000;

export interface DriverPerformanceStats {
  /** null when the driver has no ratings yet -- never fabricate a number. */
  averageRating: number | null;
  totalRatings: number;
  /** null when there isn't yet a single eligible (accepted/declined/expired) offer -- never fabricate a rate. */
  acceptanceRate: number | null;
  eligibleOfferCount: number;
}

export async function fetchDriverPerformanceStats(): Promise<DriverPerformanceStats | null> {
  const { data: authData, error: authError } = await insforge.auth.getCurrentUser();
  if (authError || !authData?.user?.id) return null;

  const { data: driver, error: driverError } = await insforge.database
    .from('drivers')
    .select('id, rating, total_ratings')
    .eq('auth_id', authData.user.id)
    .maybeSingle<DriverRatingRow>();

  if (driverError || !driver) return null;

  const { data: offers, error: offersError } = await insforge.database
    .from('dispatch_offers')
    .select('status')
    .eq('driver_id', driver.id)
    .in('status', ['accepted', 'declined', 'expired'])
    .order('offered_at', { ascending: false })
    .limit(ACCEPTANCE_RATE_OFFER_LIMIT)
    .returns<DispatchOfferStatusRow[]>();

  const eligible = offersError || !offers ? [] : offers;
  const accepted = eligible.filter((o) => o.status === 'accepted').length;
  const totalRatings = Number(driver.total_ratings) || 0;

  return {
    averageRating: totalRatings > 0 ? Number(driver.rating) || 0 : null,
    totalRatings,
    acceptanceRate: eligible.length > 0 ? Math.round((accepted / eligible.length) * 100) : null,
    eligibleOfferCount: eligible.length,
  };
}
