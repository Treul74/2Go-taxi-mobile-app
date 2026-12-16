import { getHex9 } from '@/core/spatialEngine';
import { calculateDistanceMeters } from '@/lib/distance';
import * as GPSManager from '@/navigation/NavigationEngine/GPSManager';
import type { GPSFix } from '@/navigation/NavigationEngine/types';
import type { Location as LocationType } from '@/types';
import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';

/** Re-run reverse geocoding only after moving at least this far from the last geocoded point... */
const GEOCODE_MIN_DISTANCE_METERS = 150;
/** ...and not more often than this, however fast the device moves. */
const GEOCODE_MIN_INTERVAL_MS = 15000;

interface GeocodedPlace {
  latitude: number;
  longitude: number;
  address: string;
  province: string | null;
  at: number;
}

/**
 * Hook to get and track user's current location
 * Requests permissions and provides current coordinates with H3 spatial indexing
 *
 * GPS acquisition itself goes entirely through GPSManager (the only file
 * allowed to create a location subscription — see
 * src/navigation/NavigationEngine/GPSManager.ts). This hook is a consumer,
 * not an owner: it calls `acquire`/`release` rather than
 * `Location.watchPositionAsync` directly, so it can be (and is) used by more
 * than one component at once — e.g. directly here and indirectly via
 * `useSnappedLocation` in the same screen — without starting a second
 * watcher. Only the `Location.PermissionStatus` enum is imported from
 * `expo-location` directly, for typing this hook's existing public
 * `permissionStatus` field; no location API is called on it.
 *
 * Returns:
 * - location: { latitude, longitude, address, hex9 }
 * - hex9: H3 hexagon index at resolution 9 (≈170m precision)
 */
export function useCurrentLocation() {
  const [location, setLocation] = useState<LocationType | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [permissionStatus, setPermissionStatus] = useState<Location.PermissionStatus | null>(null);
  const [province, setProvince] = useState<string | null>(null);
  // Last reverse-geocoded place, reused for every fix until the device has
  // really moved — geocoding on every GPS fix is slow, rate-limited and
  // pointless for a few metres of drift.
  const lastGeocode = useRef<GeocodedPlace | null>(null);
  const geocodeInFlight = useRef(false);

  /** Address + province for a coordinate, hitting the geocoder only when needed (or when `force` is set, e.g. a manual refetch). */
  async function resolvePlace(
    latitude: number,
    longitude: number,
    force: boolean
  ): Promise<{ address: string; province: string | null }> {
    const cached = lastGeocode.current;
    if (cached && !force) {
      const moved = calculateDistanceMeters(cached.latitude, cached.longitude, latitude, longitude);
      const fresh = Date.now() - cached.at < GEOCODE_MIN_INTERVAL_MS;
      if (moved < GEOCODE_MIN_DISTANCE_METERS || fresh || geocodeInFlight.current) {
        return { address: cached.address, province: cached.province };
      }
    }
    if (geocodeInFlight.current && cached) {
      return { address: cached.address, province: cached.province };
    }

    geocodeInFlight.current = true;
    let address = cached?.address ?? 'Current Location';
    let province = cached?.province ?? null;
    try {
      const [place] = await Location.reverseGeocodeAsync({ latitude, longitude });
      if (place) {
        address = `${place.street || ''}, ${place.city || ''}, ${place.region || ''}`.trim();
        province = place.region || place.subregion || null;
      }
      lastGeocode.current = { latitude, longitude, address, province, at: Date.now() };
    } catch {
      // Silent failure for geocoding — keep the previous (or default) address.
    } finally {
      geocodeInFlight.current = false;
    }
    return { address, province };
  }

  useEffect(() => {
    let isMounted = true;

    // Applies a GPS fix: reverse geocodes it, indexes it, and updates state.
    // Called for every update GPSManager delivers, not just the first.
    async function applyFix(fix: GPSFix) {
      const { address: formattedAddress, province: provinceName } = await resolvePlace(
        fix.coordinate.latitude,
        fix.coordinate.longitude,
        false
      );

      if (!isMounted) return;

      setProvince((prev) => (prev === provinceName ? prev : provinceName));

      const hex9 = getHex9(fix.coordinate.latitude, fix.coordinate.longitude);

      setLocation({
        latitude: fix.coordinate.latitude,
        longitude: fix.coordinate.longitude,
        address: formattedAddress || 'Current Location',
        hex9,
      });

      // A fix can only arrive with access granted — also clears an earlier
      // failure once GPSManager resumes tracking after a grant.
      setPermissionStatus(Location.PermissionStatus.GRANTED);
      setError(null);
      setLoading(false);
    }

    // Keeps this hook's state live when access changes after mount (banner
    // grant, return from Settings, location switched on/off). GPSManager
    // restarts the watcher itself; this only mirrors the status.
    const unsubscribePermission = GPSManager.on('PERMISSION_CHANGED', ({ payload }) => {
      if (!isMounted) return;
      if (!payload.servicesEnabled) {
        setError('Location services are disabled');
      } else if (!payload.foregroundGranted) {
        setPermissionStatus(Location.PermissionStatus.DENIED);
        setError('Location permission denied');
      } else {
        setPermissionStatus(Location.PermissionStatus.GRANTED);
        setError(null);
      }
    });

    let unsubscribeFix: (() => void) | null = null;

    async function startWatchingLocation() {
      try {
        // Stays subscribed even if the start below fails: GPSManager retries
        // the start once access is granted, and fixes then arrive here.
        unsubscribeFix = GPSManager.onFix(applyFix);

        // A sibling consumer may already have GPSManager tracking active —
        // seed immediately from its last fix instead of waiting for the
        // next tick, matching the old hook's "apply the initial read right
        // away" feel.
        const existingFix = GPSManager.getLastFix();
        if (existingFix) {
          applyFix(existingFix);
        }

        await GPSManager.acquire('foreground', 'customerBalanced');
        if (!isMounted) return;
        setPermissionStatus(Location.PermissionStatus.GRANTED);
      } catch (err) {
        if (!isMounted) return;

        const code = err instanceof GPSManager.GPSManagerError ? err.code : null;
        if (code === 'SERVICES_DISABLED') {
          setError('Location services are disabled');
        } else if (code === 'PERMISSION_DENIED') {
          setPermissionStatus(Location.PermissionStatus.DENIED);
          setError('Location permission denied');
        } else {
          setError('Failed to get location');
        }
        setLoading(false);
      }
    }

    startWatchingLocation();

    return () => {
      isMounted = false;
      unsubscribeFix?.();
      unsubscribePermission();
      GPSManager.release();
    };
  }, []);

  const refetch = async () => {
    setLoading(true);
    setError(null);

    try {
      const fix = await GPSManager.getCurrentFix('customerBalanced');
      if (!fix) throw new Error('Location unavailable');

      const { address: formattedAddress, province: provinceName } = await resolvePlace(
        fix.coordinate.latitude,
        fix.coordinate.longitude,
        true
      );

      setProvince(provinceName);

      const hex9 = getHex9(fix.coordinate.latitude, fix.coordinate.longitude);

      setLocation({
        latitude: fix.coordinate.latitude,
        longitude: fix.coordinate.longitude,
        address: formattedAddress || 'Current Location',
        hex9,
      });
    } catch (err: any) {
      setError('Failed to refresh location');
    } finally {
      setLoading(false);
    }
  };

  return {
    location,
    loading,
    error,
    permissionStatus,
    province,
    refetch,
    hasPermission: permissionStatus === Location.PermissionStatus.GRANTED,
  };
}
