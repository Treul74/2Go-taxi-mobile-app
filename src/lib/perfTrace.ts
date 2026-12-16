/**
 * Development-only booking/dispatch timing marks. Each mark logs how long it
 * came after the trace's start, e.g.
 *   [perf] booking 4c09…: order_created +812ms
 * Nothing is logged, stored or sent in production builds.
 */
const starts = new Map<string, number>();

/** Starts (or restarts) a timeline, e.g. perfStart('booking'). */
export function perfStart(trace: string): void {
  if (!__DEV__) return;
  starts.set(trace, Date.now());
}

/** Logs a stage of a timeline started with perfStart(); `detail` is appended as-is. */
export function perfMark(trace: string, stage: string, detail?: string): void {
  if (!__DEV__) return;
  const start = starts.get(trace);
  const elapsed = start != null ? `+${Date.now() - start}ms` : '(no start)';
  console.log(`[perf] ${trace}: ${stage} ${elapsed}${detail ? ` ${detail}` : ''}`);
}

/** Logs a lag measured against a server timestamp (clock skew between device and server applies). */
export function perfLag(trace: string, stage: string, serverIso: string | null | undefined): void {
  if (!__DEV__ || !serverIso) return;
  console.log(`[perf] ${trace}: ${stage} ${Date.now() - new Date(serverIso).getTime()}ms after server`);
}
