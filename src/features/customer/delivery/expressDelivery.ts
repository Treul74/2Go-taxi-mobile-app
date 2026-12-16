import { Ionicons } from '@expo/vector-icons';
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { vehicleIcons } from '@/constants/vehicleIcons';
import { useNow } from '@/hooks/useNow';
import { useDeliveryStore, useRideStore } from '@/state';
import { buildFareRouteKey } from '@/state/rideStore';
import type { DeliveryCourierKey, DeliveryScheduleKey } from '@/state/deliveryStore';

export type ScheduleKey = DeliveryScheduleKey;
export type CourierKey = DeliveryCourierKey;

export interface ScheduleOption {
  key: ScheduleKey;
  label: string;
  price: number;
  etaAddedMinutes: number;
  info?: string;
}

export interface CourierOption {
  key: CourierKey;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
}

// Reference-only placeholder prices for the three delivery speed tiers (see
// the attached design reference). These are NOT computed by any pricing
// engine and must not be treated as authoritative -- the real per-tier fare
// formula is a backend task that comes after this screen. Only the "as soon
// as possible" fare is tied to anything real (vehicleOptions' computed
// Express fare); these three stay static until that pricing work happens.
// Shared by ExpressOrderScreen and RecipientDetailsScreen so both read the
// same figures instead of duplicating them.
export const SCHEDULE_OPTIONS: ScheduleOption[] = [
  { key: 'asap', label: 'As soon as possible', price: 31, etaAddedMinutes: 0 },
  { key: '30min', label: '30 minutes longer', price: 27, etaAddedMinutes: 30, info: 'Your package is picked up a little later in exchange for a lower price.' },
  { key: '2hr', label: 'In 2 hours', price: 22, etaAddedMinutes: 120, info: 'Your package is picked up within the next 2 hours for the lowest price.' },
];

export const COURIER_OPTIONS: CourierOption[] = [
  { key: 'any', label: 'Any nearby courier', icon: 'navigate-circle-outline' },
  { key: 'bike', label: 'Motorbike courier', icon: vehicleIcons.bike },
  { key: 'car', label: 'Car courier', icon: vehicleIcons.economy },
];

/**
 * Shown wherever "Any nearby courier" is presented to the passenger (the
 * courier picker and the Enter Details summary), so the pricing basis and
 * car-fallback behavior are visible before the order is placed -- approved
 * product behavior; see audit_reports/106-108. "Any" always submits
 * vehicleType 'bike' (so is always charged the Motorbike fare) and
 * courierTier 'any'; dispatch_next() searches for a motorbike driver first
 * and only offers an eligible economy/car driver as a fallback in the
 * final minute of the search window. One constant so this copy can never
 * drift between the two screens that show it.
 */
export const ANY_COURIER_EXPLANATION =
  'Motorbike pricing applies. A car courier may be assigned if no motorbike courier is available.';

/**
 * Shared Express delivery pricing/ETA estimate, derived from the schedule
 * and courier selected on the Express order form (persisted in
 * deliveryStore) plus the real route/vehicle data from rideStore. Both the
 * Express order form and the Enter Details screen call this instead of each
 * recomputing the figures, so the numbers never drift between the two
 * screens.
 */
export function useExpressDeliveryEstimate() {
  const now = useNow();

  const { pickup, destination, routeDistanceKm, routeDurationMinutes, vehicleOptions, isFareCalculating, fareEstimateRouteKey } = useRideStore(
    useShallow((s) => ({
      pickup: s.pickup,
      destination: s.destination,
      routeDistanceKm: s.routeDistanceKm,
      routeDurationMinutes: s.routeDurationMinutes,
      vehicleOptions: s.vehicleOptions,
      isFareCalculating: s.isFareCalculating,
      fareEstimateRouteKey: s.fareEstimateRouteKey,
    })),
  );

  const schedule = useDeliveryStore((s) => s.schedule);
  const courier = useDeliveryStore((s) => s.courierOption);

  const bikeVehicle = vehicleOptions.find((v) => v.id === 'bike');
  const carVehicle = vehicleOptions.find((v) => v.id === 'economy');

  const selectedOption = SCHEDULE_OPTIONS.find((o) => o.key === schedule) ?? SCHEDULE_OPTIONS[0];
  const courierOption = COURIER_OPTIONS.find((c) => c.key === courier) ?? COURIER_OPTIONS[0];

  // Pickup ETA is the real, route-derived Express estimate plus the
  // selected schedule tier's offset -- only the offset/tier price is a
  // placeholder, the base number is live.
  const pickupEtaMinutes = bikeVehicle && bikeVehicle.eta > 0 ? bikeVehicle.eta : null;
  const totalEtaMinutes = pickupEtaMinutes !== null
    ? pickupEtaMinutes + selectedOption.etaAddedMinutes + (routeDurationMinutes ?? 0)
    : null;

  const deliveryByLabel = useMemo(() => {
    if (totalEtaMinutes === null) return null;
    const arrival = new Date(now + totalEtaMinutes * 60000);
    return arrival.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }, [totalEtaMinutes, now]);

  // Vehicle category/type for the currently selected courier -- real data
  // from rideStore.vehicleOptions where available, otherwise left undefined
  // (never a hardcoded/fabricated vehicle model).
  const vehicleForCourier = courier === 'car' ? carVehicle : bikeVehicle;

  // The live, route-derived "as soon as possible" fare for whichever
  // vehicle the current courier selection maps to -- the exact number
  // calculate_fare_breakdown() will charge server-side, since
  // rideStore.calculateVehicleFares() mirrors that same formula against the
  // same vehicle_classes_public rates (see that function's own comment; see
  // also audit_reports/112-113). Only trusted when ALL of these hold:
  //   - fareEstimateRouteKey (stamped by calculateVehicleFares() only on a
  //     successful, non-superseded completion) matches this exact
  //     pickup/destination right now -- the authoritative "does this
  //     estimate belong to the route on screen" check (audit 114), true
  //     the instant pickup/destination changes even before isFareCalculating
  //     has had a chance to flip, closing the render-gap audit 113 flagged.
  //   - !isFareCalculating -- a newer route's fare isn't still being fetched
  //     (kept as defense in depth alongside the key check above).
  //   - eta > 0 -- vehicleOptions starts with eta=0 and a floor-only
  //     estimatedFare (vehicleMultiplier * minFare -- see buildVehicleCatalog)
  //     before any route has ever been priced.
  //   - estimatedFare is finite and > 0 -- never display K0/NaN.
  // Any failure falls through to null, and from there to the static
  // placeholder below, instead of showing a stale or not-yet-real number.
  const currentRouteKey = buildFareRouteKey(pickup, destination);
  const liveAsapFare =
    currentRouteKey !== null &&
    currentRouteKey === fareEstimateRouteKey &&
    !isFareCalculating &&
    vehicleForCourier &&
    vehicleForCourier.eta > 0 &&
    Number.isFinite(vehicleForCourier.estimatedFare) &&
    vehicleForCourier.estimatedFare > 0
      ? vehicleForCourier.estimatedFare
      : null;

  // The price for whichever schedule tier is currently selected. 'asap' is
  // the only tier the backend can actually price (see SCHEDULE_OPTIONS'
  // own comment and handleOrder's "Coming soon" guard in
  // RecipientDetailsScreen), so it's the only one that ever swaps in the
  // live number; '30min'/'2hr' always keep their existing static
  // placeholder unchanged. One shared value so the Express order summary
  // and both Enter Details price rows can never disagree about the current
  // selection's price.
  const displayPrice = schedule === 'asap' ? (liveAsapFare ?? selectedOption.price) : selectedOption.price;

  return {
    pickup,
    destination,
    routeDistanceKm,
    routeDurationMinutes,
    schedule,
    courier,
    selectedOption,
    courierOption,
    vehicleForCourier,
    pickupEtaMinutes,
    totalEtaMinutes,
    deliveryByLabel,
    liveAsapFare,
    displayPrice,
  };
}
