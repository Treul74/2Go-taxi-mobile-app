import { createAdminClient } from 'npm:@insforge/sdk';

/**
 * Scheduled dispatch sweep (see schedules: dispatch-sweep, every 5 seconds).
 * Calls public.dispatch_sweep(), which times out unanswered driver offers,
 * offers each waiting order to the next nearest available driver, and
 * expires orders whose search window has ended. All dispatch logic lives in
 * the database; this function is only the timer. Invoked only by the
 * schedule, authenticated via the X-Cron-Secret header against CRON_SECRET.
 *
 * dispatch_sweep() locks its candidate orders with `FOR UPDATE OF o SKIP
 * LOCKED` (see migrations/20261210044646_sequential-driver-dispatch.sql), so
 * an invocation that is still running when the next one fires simply skips
 * the rows the first run already holds -- concurrency safety comes from the
 * database, not from anything this function does.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export default async function (req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const cronSecret = Deno.env.get('CRON_SECRET');
  const provided = req.headers.get('X-Cron-Secret');
  if (!cronSecret || provided !== cronSecret) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const startedAt = Date.now();

  try {
    const admin = createAdminClient({
      baseUrl: Deno.env.get('INSFORGE_BASE_URL'),
      apiKey: Deno.env.get('API_KEY'),
    });

    const { data, error } = await admin.database.rpc('dispatch_sweep');
    const durationMs = Date.now() - startedAt;

    if (error) {
      // RPC error messages come from our own dispatch_sweep()/dispatch_next(),
      // never from user input, so logging them is safe.
      console.error(`dispatch-sweep: rpc error after ${durationMs}ms: ${error.message}`);
      return json({ error: error.message }, 500);
    }

    const advancedCount = typeof data === 'number' ? data : 0;
    console.log(`dispatch-sweep: advanced ${advancedCount} order(s) in ${durationMs}ms`);
    return json({ advancedCount, durationMs });
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : 'unknown error';
    console.error(`dispatch-sweep: unexpected failure after ${durationMs}ms: ${message}`);
    return json({ error: 'Internal error' }, 500);
  }
}
