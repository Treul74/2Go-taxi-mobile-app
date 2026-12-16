import { Location, PaymentMethod, VehicleType, UploadedDocument } from '@/types';

// Driver Types
export interface DriverStats {
  /** null when the driver has no ratings yet -- never fabricated. */
  averageRating: number | null;
  totalRatings: number;
  /** null when there isn't yet a single eligible (accepted/declined/expired) dispatch offer -- never fabricated. */
  acceptanceRate: number | null;
  eligibleOfferCount: number;
}

export interface IncomingRequest {
  id: string; // order id
  offerId: string; // dispatch_offers id -- what accept/decline answer
  pickup: Location;
  destination: Location;
  estimatedFare: number;
  distance: number; // km, from the driver's current location to pickup
  // 'ride' (Taxi) or 'delivery' (cargo) -- from get_my_dispatch_offer_v2.
  orderType: 'ride' | 'delivery';
  // The order's own vehicle_type/payment_method (get_my_dispatch_offer_v2
  // already returns both) -- used by the delivery request card instead of
  // the driver's own vehicleType / a hardcoded "Cash", since a courier can
  // be offered a different vehicle class per order and payment method isn't
  // guaranteed to stay cash-only forever. Optional: undefined for a
  // restored active trip (restoreActiveTrip doesn't read these, since by
  // then the request card is no longer shown).
  vehicleType?: VehicleType | null;
  paymentMethod?: PaymentMethod | null;
  // From get_my_dispatch_offer_v3's trip_distance_km/trip_duration_minutes
  // (the order's real, server-computed route -- not a Haversine guess) and,
  // for a delivery, the customer's free-text package_note. Not private (see
  // deliveryDetails below for what is), so shown on the pre-accept offer
  // card. Undefined for a restored active trip (not read by
  // restoreActiveTrip, since the request card is no longer shown by then).
  tripDistanceKm?: number | null;
  tripDurationMinutes?: number | null;
  packageDescription?: string | null;
  // Before acceptance the offer only shares the customer's first name and
  // rating; patched with the full name/rating/id after accept.
  customerName: string;
  customerRating: number;
  customerId?: string;
  expiresAt: Date;
  // Set only after acceptRequest() succeeds on a delivery order, by reading
  // delivery_details (RLS-gated to the assigned driver -- see
  // fetchAssignedDeliveryDetails()). Undefined for a ride, or before that
  // fetch resolves.
  deliveryDetails?: {
    recipientName: string | null;
    recipientPhone: string | null;
    packageNote: string | null;
    pickupComment: string | null;
    dropoffComment: string | null;
    courierTier: string | null;
  };
  // Set only by restoreActiveTrip(), from the order's server-accumulated
  // telemetry (migrations/20261210130000_trip-distance-persistence.sql), so
  // the trip screen's local distance counter can resume after a restart
  // instead of starting over from 0. Undefined on a freshly accepted trip.
  telemetryDistanceKm?: number;
  telemetryCheckpoint?: { lat: number; lng: number; accuracyM: number | null; atMs: number } | null;
  // Set once confirmDropoffArrival() succeeds (or restored from the order
  // row's dropoff_arrived_at on app restart) -- a new driver action distinct
  // from completion. Status stays 'in_progress' throughout; this flag alone
  // decides whether the trip screen still shows the "confirm arrival at
  // drop-off" step or has moved on to "confirm package delivered"/"complete
  // trip". null/undefined means not yet arrived.
  dropoffArrivedAt?: string | null;
}

// Populated once completeOrderTrip() succeeds; read by the driver's
// trip-summary screen, then cleared when the driver returns home.
export interface TripSummary {
  tripId: string;
  customerName: string;
  customerId: string;
  distance: number; // km
  duration: number; // minutes
  waitingDuration: number; // minutes
  fareAmount: number;
  serviceFeeAmount: number;
  /** Equals fareAmount; the service fee is charged separately against service credits. */
  earnings: number;
}

// Trip facts the driver app reports at completion -- no fare fields. The
// server computes fare_amount/service_fee_amount/driver_earnings from
// distance/waitingDuration and its own server-stamped timestamps.
export interface TripCompletionInput {
  customerName: string;
  distance: number; // actual distance driven, km
  duration: number; // minutes, local display only -- not sent to the server
  waitingDuration: number; // minutes
  completedAt: string; // ISO timestamp
}

// Driver Onboarding
export type OnboardingStep = 'personal' | 'vehicle' | 'documents' | 'complete';

export interface DriverOnboardingData {
  currentStep: OnboardingStep;
  personalInfo: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    dateOfBirth: string;
    nationalId: string;
    address: string;
  } | null;
  vehicleInfo: {
    make: string;
    model: string;
    year: string;
    color: string;
    plate: string;
    vehicleType: VehicleType;
  } | null;
  documents: {
    driverLicense: UploadedDocument | null;
    vehicleRegistration: UploadedDocument | null;
    insurance: UploadedDocument | null;
    profilePhoto: UploadedDocument | null;
  };
  isComplete: boolean;
}
