import { Platform } from 'react-native';

/**
 * Environment configuration
 * Centralizes access to environment variables and provides platform-specific API keys
 */

/**
 * Get the appropriate Google Maps API key for the current platform
 * Returns the key for the current platform, or undefined if it is not configured
 */
export function getGoogleMapsApiKey(): string | undefined {
  // Only the platform-specific names exist (see .env.example). There is no generic key.
  if (Platform.OS === 'web') return process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_WEB;
  if (Platform.OS === 'android') return process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_ANDROID;
  if (Platform.OS === 'ios') return process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_IOS;
  return undefined;
}

/**
 * Check if Google Maps API key is configured
 */
export function hasGoogleMapsApiKey(): boolean {
  const key = getGoogleMapsApiKey();
  return !!key && key.length > 0;
}

/**
 * Get all environment variables for debugging (redacted)
 */
export function getEnvInfo() {
  return {
    hasWebKey: !!process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_WEB,
    hasAndroidKey: !!process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_ANDROID,
    hasIosKey: !!process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY_IOS,
    platform: Platform.OS,
  };
}

