import { isInvalidTokenError } from '@/lib/auth';
import { insforge } from '@/lib/insforge';
import { useAuthStore } from '@/state/authStore';
import { useUserStore } from '@/state/userStore';

export type SupportCategory =
  | 'ride'
  | 'payment'
  | 'account'
  | 'safety'
  | 'delivery'
  | 'report_user'
  | 'other';

type Result<T> = { data: T | null; error: string | null };

/** Runs a backend call once, refreshing the session and retrying on an expired token. */
async function withSessionRetry<T>(
  call: () => PromiseLike<{ data: T | null; error: { message?: string } | null }>,
): Promise<Result<T>> {
  let { data, error } = await call();
  if (isInvalidTokenError(error) && (await useAuthStore.getState().refreshSession())) {
    ({ data, error } = await call());
  }
  return { data, error: error ? error.message ?? 'Something went wrong. Please try again.' : null };
}

/**
 * Sends a problem report to 2Go support (support_tickets). Admins pick it up
 * in the admin dashboard. Returns an error message, or null on success.
 */
export async function createSupportTicket(input: {
  category: SupportCategory;
  topic?: string | null;
  orderId?: string | null;
  message: string;
}): Promise<string | null> {
  const payload = [
    {
      customer_id: useUserStore.getState().customerAccount?.id ?? null,
      category: input.category,
      topic: input.topic ?? null,
      order_id: input.orderId ?? null,
      message: input.message.trim().slice(0, 2000),
    },
  ];
  const { error } = await withSessionRetry(async () => {
    const res = await insforge.database.from('support_tickets').insert(payload);
    return { data: null, error: res.error };
  });
  return error;
}

/**
 * Schedules permanent deletion of the signed-in account in
 * ACCOUNT_DELETION_GRACE_DAYS days. Signing back in before then cancels it
 * (see cancelPendingAccountDeletion). Returns the scheduled date.
 */
export async function requestAccountDeletion(reason?: string | null): Promise<Result<Date>> {
  const { data, error } = await withSessionRetry(() =>
    insforge.database.rpc('request_account_deletion', { p_reason: reason || null, p_source: 'app' }),
  );
  if (error) {
    return {
      data: null,
      error: error.includes('current trip')
        ? 'Finish or cancel your current trip before deleting your account.'
        : 'We could not schedule the deletion. Please check your connection and try again.',
    };
  }
  return { data: data ? new Date(String(data)) : null, error: null };
}

/**
 * Cancels a pending deletion for the signed-in account. Called after every
 * successful sign-in / session restore. Resolves true when a pending
 * deletion was actually cancelled.
 */
export async function cancelPendingAccountDeletion(): Promise<boolean> {
  const { data } = await withSessionRetry(() => insforge.database.rpc('cancel_account_deletion'));
  return data === true;
}
