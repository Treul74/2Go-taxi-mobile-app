import { router } from 'expo-router';

// router.back() with nothing to go back to (e.g. a screen reached via
// router.replace on launch) raises "GO_BACK was not handled by any navigator".
// Falls back to the entry route, which redirects to the right home screen.
export function safeBack() {
  if (router.canGoBack()) {
    router.back();
  } else {
    router.replace('/');
  }
}
