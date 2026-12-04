import { Platform } from 'react-native';

/**
 * Picks the react-native-maps `provider` prop for the current platform.
 *
 * - Android: Google Maps (`PROVIDER_GOOGLE`), unchanged.
 * - iOS: `undefined`, so MapView uses its default Apple Maps provider. Expo Go
 *   on iOS does not ship the Google Maps SDK, and forcing `PROVIDER_GOOGLE`
 *   there leaves the map blank.
 *
 * `maps` is the lazily required `react-native-maps` module.
 */
export function getMapProvider(maps: { PROVIDER_GOOGLE?: unknown }) {
  return Platform.OS === 'android' ? maps.PROVIDER_GOOGLE : undefined;
}
