import { useAuthStore, useRideStore, useUserStore } from '@/state';
import { restoreActiveDelivery, useDeliveryStore } from '@/state/deliveryStore';
import { router } from 'expo-router';
import { useEffect, useRef } from 'react';

const HOME_ROUTE = '/(customer)/(tabs)';

/**
 * Starts local-first booking recovery for the signed-in customer, from
 * whichever customer screen is shown first after a start (Discover is the
 * landing screen, Home the booking screen). Both store calls are once per
 * customer per app session and make no request without a recovery record,
 * so mounting this on several screens costs nothing extra.
 *
 * `fromLanding`: on Discover, a recorded Taxi booking (being checked,
 * waiting for the network, or restored while still searching) moves the
 * customer to Home, where it is shown -- once per mount, so going back to
 * Discover is never undone. An assigned trip opens its own screen
 * (rideStore), and a verified open delivery opens Track Delivery (below).
 */
export function useBookingRecovery({ fromLanding = false }: { fromLanding?: boolean } = {}) {
  const customerId = useUserStore((s) => s.customerAccount?.id);
  const authed = useAuthStore((s) => s.authed);
  const restoreActiveRide = useRideStore((s) => s.restoreActiveRide);
  const bookingRecoveryState = useRideStore((s) => s.bookingRecoveryState);
  const deliveryRecoveryState = useDeliveryStore((s) => s.deliveryRecoveryState);
  const recoveredDeliveryOrderId = useDeliveryStore((s) => s.recoveredDeliveryOrderId);
  const openedHome = useRef(false);

  const openHome = () => {
    if (!fromLanding || openedHome.current) return;
    openedHome.current = true;
    router.push(HOME_ROUTE);
  };

  useEffect(() => {
    if (!customerId || !authed) return;
    void restoreActiveRide(customerId).then((restored) => {
      if (restored && useRideStore.getState().status === 'matching') openHome();
    });
    void restoreActiveDelivery(customerId);
    // openHome only reads a ref and a constant option.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId, authed, restoreActiveRide]);

  // A recorded booking is being checked or waits for the network: Home
  // shows its status card (Discover has no place for it).
  useEffect(() => {
    if (bookingRecoveryState !== 'idle' || deliveryRecoveryState === 'reconnecting') openHome();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingRecoveryState, deliveryRecoveryState]);

  // A recorded delivery was verified still open: open Track Delivery once.
  // Read and cleared synchronously, so two mounted screens never both push.
  // A Taxi ride being restored takes the screen first; the delivery stays on
  // the Activity banner meanwhile.
  useEffect(() => {
    const orderId = useDeliveryStore.getState().recoveredDeliveryOrderId;
    if (!orderId) return;
    useDeliveryStore.setState({ recoveredDeliveryOrderId: null });
    if (useRideStore.getState().status !== 'idle') return;
    router.push({ pathname: '/(customer)/delivery/track', params: { orderId } });
  }, [recoveredDeliveryOrderId]);

  return customerId;
}
