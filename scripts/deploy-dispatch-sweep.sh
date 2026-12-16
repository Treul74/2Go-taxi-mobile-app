#!/usr/bin/env bash
# Deploys the dispatch-sweep edge function and its 5-second schedule to the
# InsForge project this folder is linked to (must be 2go_remake).
#
# Without this schedule, public.dispatch_sweep() never runs: an order only gets
# the single dispatch attempt made by the dispatch_new_order INSERT trigger, so
# offer timeouts, declines and "driver came online after the booking" never move
# the order on to a driver.
#
# SUPERSEDED BY migrations/20261213160000_pg-cron-native-dispatch-and-expiry-scheduling.sql
# (see audit_reports/63 and audit_reports/64). Once that migration is applied
# and verified, public.dispatch_sweep() is scheduled natively via pg_cron
# instead of this Edge Function schedule, and this script must not be run
# again -- the guard below refuses to run once it detects the native job, so
# a stray re-run can never silently bring back the old 5-second HTTP-triggered
# schedule alongside (or instead of) the pg_cron one. Kept only so the Edge
# Function path can be restored for rollback until the pg_cron cutover is
# confirmed stable; see audit_reports/64 §7 for the rollback steps.
#
# Safe to re-run before cutover: the function deploy is create-or-update, and
# the schedule is only created when no schedule named dispatch-sweep exists.
# The CRON_SECRET value is read into a shell variable and never printed.
set -euo pipefail

cd "$(dirname "$0")/.."

PROJECT_LINE="$(insforge current 2>&1 | grep -E 'Project:' || true)"
if ! grep -q '2go_remake' <<<"$PROJECT_LINE"; then
  echo "Refusing to deploy: this folder is not linked to 2go_remake ($PROJECT_LINE)." >&2
  echo "Run: insforge branch switch --parent" >&2
  exit 1
fi

# Refuse once the native pg_cron job exists -- it means the scheduling
# cutover (audit_reports/64) has already happened, and this script's job is
# done. Treat a query error (e.g. pg_cron not installed, or any other
# transient failure) as "not cut over yet" and proceed as before -- this
# guard must never be the reason the sweep schedule goes missing.
NATIVE_JOB_EXISTS="$(insforge --json db query "SELECT 1 FROM cron.job WHERE jobname = 'dispatch-sweep'" 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    try {
      const rows = JSON.parse(s);
      console.log(Array.isArray(rows) && rows.length > 0 ? "yes" : "no");
    } catch { console.log("no"); }
  });' || echo "no")"

if [ "$NATIVE_JOB_EXISTS" = "yes" ]; then
  echo "Refusing to deploy: a native pg_cron job named 'dispatch-sweep' already" >&2
  echo "exists (see migrations/20261213160000_pg-cron-native-dispatch-and-expiry-scheduling.sql)." >&2
  echo "The Edge Function schedule has been superseded. Do not recreate it." >&2
  echo "If you genuinely need to roll back to the Edge Function schedule, remove" >&2
  echo "the pg_cron job first and do so deliberately, not via this script." >&2
  exit 1
fi

APP_KEY="$(insforge current 2>&1 | sed -nE 's/.*App Key: *([a-z0-9-]+).*/\1/p')"
FUNCTION_URL="https://${APP_KEY}.function2.insforge.app/dispatch-sweep"

echo "1/2 Deploying edge function dispatch-sweep ..."
insforge functions deploy dispatch-sweep \
  --file functions/dispatch-sweep.ts \
  --name dispatch-sweep \
  --description "Runs public.dispatch_sweep(): offer timeouts, next-driver dispatch, no-driver expiry."

EXISTING="$(insforge --json schedules list | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const rows = JSON.parse(s);
    console.log(rows.some(r => r.name === "dispatch-sweep") ? "yes" : "no");
  });')"

if [ "$EXISTING" = "yes" ]; then
  echo "2/2 Schedule dispatch-sweep already exists; leaving it unchanged."
else
  echo "2/2 Creating schedule dispatch-sweep (every 5 seconds) ..."
  CRON_SECRET_VALUE="$(insforge --json secrets get CRON_SECRET | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => process.stdout.write(JSON.parse(s).value));')"
  HEADERS="$(CRON_SECRET_VALUE="$CRON_SECRET_VALUE" node -e 'process.stdout.write(JSON.stringify({"X-Cron-Secret": process.env.CRON_SECRET_VALUE}))')"
  insforge schedules create \
    --name dispatch-sweep \
    --cron "5 seconds" \
    --url "$FUNCTION_URL" \
    --method POST \
    --headers "$HEADERS" \
    --body '{}' >/dev/null
  unset CRON_SECRET_VALUE HEADERS
  echo "    Schedule created."
fi

echo "Done. Check with: insforge schedules list"
