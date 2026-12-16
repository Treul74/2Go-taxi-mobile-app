import { Alert } from 'react-native';

/**
 * Google Play "prominent disclosure": before asking for background location,
 * explain in-app what is collected and why, and require an explicit
 * "Continue" (dismissing does not count as consent). Resolves true only when
 * the user taps Continue.
 */
export function confirmBackgroundLocationDisclosure(): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      'Allow location in the background',
      '2Go collects your location while you are online as a driver or on a trip, even when the app is closed or not in use. ' +
        'This is used to send you nearby ride and delivery requests, share your live position with your customer, ' +
        'give turn-by-turn navigation and calculate fares. Location collection stops when you go offline.\n\n' +
        'On the next screen, choose "Allow all the time".',
      [
        { text: 'Not now', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Continue', onPress: () => resolve(true) },
      ],
      { cancelable: false },
    );
  });
}
