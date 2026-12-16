/**
 * App binding for the local trip recovery records (logic and rules in
 * src/lib/tripRecovery.ts): AsyncStorage as the store, the signed-in
 * InsForge user as the owner.
 */
import {
  createTripRecovery,
  type RecoveryBackendStatus,
  type RecoveryOrderType,
  type RecoveryRole,
  type RecoveryScope,
  type RecoveryWriteResult,
} from '@/lib/tripRecovery';
import { useAuthStore } from '@/state/authStore';
import AsyncStorage from '@react-native-async-storage/async-storage';

export const tripRecovery = createTripRecovery(AsyncStorage, {
  onDiscard: (scope, reason) => {
    if (__DEV__) console.warn(`[tripRecovery] Discarded ${scope.role} record: ${reason}`);
  },
});

/** The signed-in user's Customer recovery scope for `orderType`, or null when signed out. */
export function customerRecoveryScope(orderType: RecoveryOrderType): RecoveryScope | null {
  const authUserId = useAuthStore.getState().authUserId;
  return authUserId ? { authUserId, role: 'customer', orderType } : null;
}

/** The signed-in user's Driver recovery scope, or null when signed out. */
export function driverRecoveryScope(): RecoveryScope | null {
  const authUserId = useAuthStore.getState().authUserId;
  return authUserId ? { authUserId, role: 'driver' } : null;
}

/**
 * Per user, role and device: set once a full active-trip lookup has
 * succeeded here. A device without one (first run of this app version, a
 * reinstall, a new phone) can't have a record for a trip started elsewhere
 * or before, so it gets that ONE lookup; afterwards only a local record
 * leads to a backend read on login/resume.
 */
const deviceCheckKey = (role: RecoveryRole, authUserId: string) => `@2go/trip_recovery_device_checked:${role}:${authUserId}`;

export async function isRecoveryDeviceChecked(role: RecoveryRole): Promise<boolean> {
  const authUserId = useAuthStore.getState().authUserId;
  if (!authUserId) return true; // signed out: nothing to look up
  try {
    return (await AsyncStorage.getItem(deviceCheckKey(role, authUserId))) === '1';
  } catch {
    return false; // unreadable: one extra lookup is the safe side
  }
}

export async function markRecoveryDeviceChecked(role: RecoveryRole): Promise<void> {
  const authUserId = useAuthStore.getState().authUserId;
  if (!authUserId) return;
  try {
    await AsyncStorage.setItem(deviceCheckKey(role, authUserId), '1');
  } catch {
    // Not marked: the next start does the lookup once more.
  }
}

const BACKEND_STATUSES = new Set(['pending', 'accepted', 'in_progress', 'completed', 'cancelled', 'expired']);

/** Narrows an orders.status value to a recovery status (null for anything unexpected). */
export function toRecoveryStatus(status: string | null | undefined): RecoveryBackendStatus | null {
  return status && BACKEND_STATUSES.has(status) ? (status as RecoveryBackendStatus) : null;
}

/** Dev-only note when a recovery write didn't apply. Never throws, never blocks the caller. */
export function noteRecoveryWrite(label: string, result: RecoveryWriteResult): void {
  if (__DEV__ && !result.ok && result.reason !== 'stale') {
    console.warn(`[tripRecovery] ${label}: ${result.reason}`);
  }
}

export { isTerminalBackendStatus } from '@/lib/tripRecovery';
export type { TripRecoveryRecord, RecoveryScope, RecoveryOrderType } from '@/lib/tripRecovery';
