import { createAdminClient } from 'npm:@insforge/sdk';

/**
 * Daily sweep (schedule: account-deletion-sweep): permanently deletes every
 * account whose 14-day deletion grace period has ended without the user
 * signing back in. For each due account it removes uploaded files (profile
 * photos, driver documents) and then calls purge_account(), which deletes
 * the database rows and the auth user.
 *
 * Invoked only by the schedule, authenticated via X-Cron-Secret.
 */

const BUCKETS = ['profile-photos', 'driver-documents'];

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
  if (!cronSecret || req.headers.get('X-Cron-Secret') !== cronSecret) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const admin = createAdminClient({
    baseUrl: Deno.env.get('INSFORGE_BASE_URL'),
    apiKey: Deno.env.get('API_KEY'),
  });

  const { data: due, error } = await admin.database.rpc('due_account_deletions');
  if (error) return json({ error: error.message }, 500);

  const rows = (Array.isArray(due) ? due : []) as { auth_id: string; storage_keys: string[] | null }[];
  let purged = 0;
  const failures: string[] = [];

  for (const row of rows) {
    // Files first: once the rows are gone the keys can't be found again.
    // A missing object (wrong bucket, already removed) is not an error.
    for (const key of row.storage_keys ?? []) {
      for (const bucket of BUCKETS) {
        try {
          await admin.storage.from(bucket).remove(key);
        } catch {
          // ignore
        }
      }
    }

    const { data: ok, error: purgeError } = await admin.database.rpc('purge_account', {
      p_auth_id: row.auth_id,
    });
    if (purgeError) {
      failures.push(purgeError.message);
    } else if (ok === true) {
      purged += 1;
    }
  }

  return json({ due: rows.length, purged, failed: failures.length, errors: failures.slice(0, 5) });
}
