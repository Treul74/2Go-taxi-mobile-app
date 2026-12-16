import { insforge } from '@/lib/insforge';
import { useAuthStore, useDriverStore, useMessagingStore, useRideStore, useUserStore } from '@/state';
import { resetDeliveryIntentCheck, useDeliveryStore } from '@/state/deliveryStore';

/**
 * Signs out and clears the session plus the Customer/Driver/Messaging
 * stores' cached data (ride history TTL, conversations, active trip, etc.).
 * Those stores are module-level singletons that would otherwise survive a
 * sign-out, so a different account signing in on the same device could
 * briefly see the previous account's data. Clears AUTH_KEY only, never
 * ONBOARDING_COMPLETE. Callers navigate afterwards.
 */
export async function signOutAndResetApp(): Promise<void> {
  await insforge.auth.signOut();
  insforge.setAccessToken(null);
  useRideStore.getState().resetRide();
  resetDeliveryIntentCheck();
  // The persisted Activity banner pointer isn't per user: drop it so the
  // next account never sees this one's delivery. This user's own recovery
  // record (kept, keyed by their auth id) rebuilds it on their next sign-in.
  useDeliveryStore.getState().setActiveDelivery(null);
  useDriverStore.getState().resetDriver();
  useMessagingStore.getState().resetMessaging();
  await useAuthStore.getState().setAuthed(false);
  useUserStore.getState().setRole('passenger');
}
