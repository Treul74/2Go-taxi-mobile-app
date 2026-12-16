import * as GPSManager from '@/navigation/NavigationEngine/GPSManager';
import { useUserStore } from '@/state/userStore';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, Platform } from 'react-native';

/**
 * What the location banner should ask for, in priority order:
 * - `checking`: first native check hasn't resolved yet (render nothing, so a
 *   granted user never sees the banner flash).
 * - `services-off`: the phone's own location switch is off.
 * - `needs-permission`: not granted yet, and the OS will still show its dialog.
 * - `blocked`: not granted, and the OS won't show its dialog again — Settings only.
 * - `imprecise`: Driver granted only approximate location (driver fixes need precise).
 * - `ok`: nothing to show.
 */
export type LocationAccessState = 'checking' | 'ok' | 'services-off' | 'needs-permission' | 'blocked' | 'imprecise';

function toAccessState(status: GPSManager.GPSPermissionStatus, isDriver: boolean): LocationAccessState {
  if (!status.servicesEnabled) return 'services-off';
  if (!status.foregroundGranted) return status.canAskAgain ? 'needs-permission' : 'blocked';
  if (isDriver && !status.preciseGranted) return 'imprecise';
  return 'ok';
}

function openLocationSettings(): Promise<void> {
  if (Platform.OS === 'android') {
    return Linking.sendIntent('android.settings.LOCATION_SOURCE_SETTINGS').catch(() => Linking.openSettings());
  }
  return Linking.openSettings();
}

/**
 * Live foreground-location access state for the location banner, plus the one
 * action that fixes it. A thin consumer of GPSManager (which stays the only
 * owner of permission and GPS): it reads status without prompting on mount
 * and every time the app returns to the foreground (e.g. back from
 * Settings), and only opens the native permission dialog when the user taps
 * the banner's button. Nothing is persisted — every cold launch starts from
 * a fresh native check, so the banner reappears while access is missing.
 */
export function useLocationAccess(enabled: boolean) {
  const isDriver = useUserStore((state) => state.role === 'driver');
  const [status, setStatus] = useState<GPSManager.GPSPermissionStatus | null>(null);
  const [resolving, setResolving] = useState(false);
  const resolvingRef = useRef(false);

  const recheck = useCallback(() => {
    GPSManager.checkPermissions()
      .then(setStatus)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!enabled) return;

    // Also picks up changes made elsewhere (e.g. a recenter tap's prompt).
    const unsubscribe = GPSManager.on('PERMISSION_CHANGED', (event) => setStatus(event.payload));
    recheck();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') recheck();
    });

    return () => {
      unsubscribe();
      subscription.remove();
    };
  }, [enabled, recheck]);

  const state: LocationAccessState = status ? toAccessState(status, isDriver) : 'checking';

  /** Runs the action for the current state. Guarded so only one native dialog can be open at a time. */
  const resolve = useCallback(async () => {
    if (resolvingRef.current) return;
    resolvingRef.current = true;
    setResolving(true);
    try {
      if (state === 'needs-permission') {
        await GPSManager.requestPermissions('foreground').catch(() => undefined);
      } else if (state === 'services-off') {
        await GPSManager.requestLocationServices().catch(() => openLocationSettings());
      } else if (state === 'blocked' || state === 'imprecise') {
        await Linking.openSettings();
      }
    } catch {
      // Settings couldn't be opened — the banner simply stays.
    } finally {
      resolvingRef.current = false;
      setResolving(false);
      recheck();
    }
  }, [state, recheck]);

  return { state, resolve, resolving };
}
