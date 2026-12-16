import { calculateDistanceKm } from '@/lib/distance';
import { reportTripTelemetry } from '@/features/driver/services/driverOrders';
import * as GPSManager from '@/navigation/NavigationEngine/GPSManager';
import { useEffect, useRef } from 'react';

interface TelemetryCoordinate {
  latitude: number;
  longitude: number;
}

/** How often the ping checks whether a send is due. */
const TELEMETRY_TICK_MS = 5000;
/**
 * Re-send an unchanged position at least this often, so driver_current_lat/lng,
 * last_seen_at (abandoned_pickup_after/abandoned_trip_after staleness checks)
 * and the customer app's realtime freshness watchdog (ACTIVE_REALTIME_FRESH_MS
 * in rideStore.ts, 10s) never go stale while the driver is genuinely
 * stationary -- e.g. waiting at pickup or stopped in traffic.
 */
const TELEMETRY_HEARTBEAT_MS = 8000;
/**
 * Skip sending when the driver has moved less than this since the last fix
 * actually sent. Matches report_trip_telemetry_core()'s own minimum-move
 * floor (greatest(8, ...) metres) -- anything smaller could never register
 * as movement server-side anyway, so skipping it loses nothing.
 */
const TELEMETRY_MIN_MOVE_M = 8;

/**
 * Reports position/heading on the order row while an order is active,
 * through report_trip_telemetry() -- which both updates
 * driver_current_lat/lng/heading (live position) and validates the fix into
 * the server-accumulated trip distance (see
 * migrations/20261210130000_trip-distance-persistence.sql). Reads
 * location/heading through refs so the interval itself is only set up once
 * per orderId -- it doesn't restart on every GPS tick, which would drift the
 * cadence away from 5s. Accuracy comes straight from GPSManager's last raw
 * fix -- the only GPS subscription owner -- rather than a second one.
 *
 * Ticks every TELEMETRY_TICK_MS but only actually sends when the driver has
 * moved at least TELEMETRY_MIN_MOVE_M or the heartbeat is due -- halving the
 * request rate while genuinely stationary, with no loss of distance accuracy
 * (nothing moved, so there was nothing to add) and no loss of position
 * freshness (the position hasn't changed either).
 */
export function useDriverTelemetryPing(
  orderId: string | undefined,
  location: TelemetryCoordinate | null,
  heading: number
) {
  const locationRef = useRef(location);
  const headingRef = useRef(heading);
  // Position/time of the last fix actually sent (not every tick) -- the
  // heartbeat and movement checks compare against what the server last
  // received, the same pattern driverStore's drivers-table publisher uses.
  const lastSentRef = useRef<{ latitude: number; longitude: number; at: number } | null>(null);

  useEffect(() => {
    locationRef.current = location;
  }, [location]);

  useEffect(() => {
    headingRef.current = heading;
  }, [heading]);

  useEffect(() => {
    if (!orderId) return;
    lastSentRef.current = null;

    const interval = setInterval(() => {
      const current = locationRef.current;
      if (!current) return;

      const last = lastSentRef.current;
      const movedM = last
        ? calculateDistanceKm(last.latitude, last.longitude, current.latitude, current.longitude) * 1000
        : Infinity;
      const heartbeatDue = !last || Date.now() - last.at >= TELEMETRY_HEARTBEAT_MS;
      if (!heartbeatDue && movedM < TELEMETRY_MIN_MOVE_M) return;

      lastSentRef.current = { ...current, at: Date.now() };
      const accuracy = GPSManager.getLastFix()?.accuracy ?? null;
      reportTripTelemetry(orderId, current.latitude, current.longitude, accuracy, headingRef.current);
    }, TELEMETRY_TICK_MS);

    return () => clearInterval(interval);
  }, [orderId]);
}
