import { setChrome } from '@/navigation/NavigationEngine/CameraController';
import { useCallback, useEffect } from 'react';
import { useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { bookingCardHeight } from './bookingCardLayout';

/** The booking card's fixed height for the current window (see `bookingCardLayout.ts`). Also used by CustomerHome to place the floating buttons just above the card. */
export function useBookingCardHeight(): number {
  const { height } = useWindowDimensions();
  return bookingCardHeight(height);
}

/**
 * Stable height plus an `onLayout` for the booking card root: reports the
 * card's real measured height to CameraController's chrome, so the route
 * auto-fit keeps the whole route above the card. The reservation is
 * released when the card unmounts (e.g. matching starts).
 */
export function useBookingCardLayout(): { height: number; onLayout: (event: LayoutChangeEvent) => void } {
  const height = useBookingCardHeight();

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setChrome({ bottomSheetHeight: Math.round(event.nativeEvent.layout.height) });
  }, []);

  useEffect(() => () => setChrome({ bottomSheetHeight: 0 }), []);

  return { height, onLayout };
}
