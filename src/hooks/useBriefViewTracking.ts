import { useEffect, useState } from 'react';

/**
 * Value for a map Marker's `tracksViewChanges` prop when the marker's children
 * change occasionally (e.g. a rotating arrow) rather than animating forever.
 *
 * `tracksViewChanges={true}` makes the map re-rasterize the marker every
 * frame, which is costly; `false` freezes the snapshot. This returns true for
 * `durationMs` after mount and after each change of `trigger`, then false, so
 * the marker is re-captured when its content changes and is otherwise cheap.
 *
 * Pass a coarse `trigger` (e.g. heading rounded to 10°) so a stream of GPS
 * updates doesn't keep it permanently on.
 */
export function useBriefViewTracking(trigger: unknown, durationMs = 300): boolean {
  const [state, setState] = useState({ trigger, tracking: true });

  // Adjusting state while rendering (the documented "derive from props" pattern):
  // a new trigger re-arms tracking without an extra effect-driven render.
  if (!Object.is(state.trigger, trigger)) {
    setState({ trigger, tracking: true });
  }

  useEffect(() => {
    if (!state.tracking) return;
    const timer = setTimeout(() => {
      setState((current) => ({ ...current, tracking: false }));
    }, durationMs);
    return () => clearTimeout(timer);
  }, [state, durationMs]);

  return state.tracking;
}
