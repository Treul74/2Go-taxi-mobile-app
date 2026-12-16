import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

/**
 * Runs `callback` immediately and then every `intervalMs`, but only while the
 * app is in the foreground. The interval is dropped when the app is
 * backgrounded and restarted (with an immediate run) when it returns, so
 * background polling never burns battery/data. Always calls the latest
 * `callback` without restarting the timer.
 *
 * With `intervalMs` null there is no interval: `callback` runs once when
 * enabled and again each time the app returns to the foreground.
 */
export function usePollWhileActive(callback: () => void, intervalMs: number | null, enabled = true): void {
  const latest = useRef(callback);
  useEffect(() => {
    latest.current = callback;
  }, [callback]);

  useEffect(() => {
    if (!enabled) return;

    let interval: ReturnType<typeof setInterval> | null = null;
    let running = false;
    const run = () => latest.current();
    const start = () => {
      if (running) return;
      running = true;
      run();
      if (intervalMs !== null) interval = setInterval(run, intervalMs);
    };
    const stop = () => {
      running = false;
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
    };

    if (AppState.currentState === 'active') start();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') start();
      else stop();
    });

    return () => {
      subscription.remove();
      stop();
    };
  }, [intervalMs, enabled]);
}
