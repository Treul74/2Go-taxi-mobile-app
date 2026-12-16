import { isInvalidTokenError } from '@/lib/auth';
import { insforge } from '@/lib/insforge';
import { useAuthStore } from '@/state/authStore';

/**
 * Publishes the online driver's position to drivers.current_lat/current_lng
 * through the update_driver_location RPC -- the only write path the database
 * allows. The server validates the driver (approved + online), the
 * coordinates, and stamps location_updated_at with server time; going
 * offline clears the location server-side.
 *
 * Called by driverStore's location publisher, never from screens.
 */

/** Result codes returned by update_driver_location (see the 20261210043853 migration). */
export type DriverLocationResult =
  | 'OK'
  | 'STALE'
  | 'NOT_ONLINE'
  | 'NOT_APPROVED'
  | 'NOT_DRIVER'
  | 'INVALID';

export async function updateDriverLocation(
  latitude: number,
  longitude: number,
  capturedAt: Date
): Promise<{ result: DriverLocationResult | null; errorMessage: string | null }> {
  const publish = () =>
    insforge.database.rpc('update_driver_location', {
      p_lat: latitude,
      p_lng: longitude,
      p_captured_at: capturedAt.toISOString(),
    });

  let { data, error } = await publish();

  // Same once-only token refresh the trip telemetry calls use.
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await publish());
  }

  if (error) return { result: null, errorMessage: error.message };
  return { result: data as DriverLocationResult, errorMessage: null };
}
