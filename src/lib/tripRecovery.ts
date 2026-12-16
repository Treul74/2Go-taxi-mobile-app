/**
 * Local trip recovery records -- a pure module (no React Native imports), so
 * it runs under `node --test`. src/services/tripRecovery.ts binds it to
 * AsyncStorage and the signed-in user.
 *
 * A record is a recovery INDEX, never the booking itself: it says which order
 * this device was working on (or was about to create/accept) so a restart can
 * verify that one order against InsForge. Nothing here is proof of ownership
 * or current status -- callers always re-read the order before acting on it.
 *
 * Stored per user AND role (`@2go/trip_recovery:driver:<authUserId>`,
 * `@2go/trip_recovery:customer:<taxi|delivery>:<authUserId>`), so a Customer
 * record and a Driver record of the same account never touch each other. Holds ids, statuses and timestamps only -- no addresses, names,
 * phone numbers or fares.
 */

export const TRIP_RECOVERY_SCHEMA_VERSION = 1;

export type RecoveryRole = 'customer' | 'driver';
export type RecoveryOrderType = 'taxi' | 'delivery';

/**
 * What this device was doing with the order:
 *  - creating:   order creation request about to be / being sent (orderId may be null)
 *  - accepting:  driver acceptance RPC about to be / being sent
 *  - active:     the backend confirmed the order exists / is assigned
 *  - cancelling: the user asked to cancel; not yet confirmed by the backend
 */
export type RecoveryLocalState = 'creating' | 'accepting' | 'active' | 'cancelling';

export type RecoveryBackendStatus = 'pending' | 'accepted' | 'in_progress' | 'completed' | 'cancelled' | 'expired';

export interface TripRecoveryRecord {
  schemaVersion: typeof TRIP_RECOVERY_SCHEMA_VERSION;
  authUserId: string;
  role: RecoveryRole;
  orderType: RecoveryOrderType;
  orderId: string | null;
  localState: RecoveryLocalState;
  /** Last status the backend reported for this order (null until it has said anything). */
  backendStatus: RecoveryBackendStatus | null;
  /** The order row's own updated_at for backendStatus -- orders older events behind newer ones. */
  backendUpdatedAt: string | null;
  /** Customer creation intents: the key sent with the create request (reused on retry). */
  idempotencyKey: string | null;
  createdAt: string;
  updatedAt: string;
  /** When the backend last confirmed this order's status (null = never verified). */
  lastVerifiedAt: string | null;
  /** Incremented on every write; lets a caller refuse to overwrite a record it didn't read. */
  revision: number;
}

/**
 * Whose record this is. A Customer can have a Taxi ride and a Delivery open
 * at once, so customer records are kept per order type; a Driver has one
 * active job at a time (enforced by the backend), so one driver record.
 */
export type RecoveryScope =
  | { authUserId: string; role: 'customer'; orderType: RecoveryOrderType }
  | { authUserId: string; role: 'driver'; orderType?: undefined };

/** Minimal async key-value contract (AsyncStorage satisfies it). */
export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Which record a write is meant for. Every given field must match the stored record. */
export interface RecordMatch {
  orderId?: string | null;
  idempotencyKey?: string;
  revision?: number;
}

export type RecoveryWriteResult =
  | { ok: true; record: TripRecoveryRecord | null }
  | { ok: false; reason: 'conflict' | 'not_found' | 'cleared' | 'stale' | 'storage_error'; record: TripRecoveryRecord | null };

export interface NewRecoveryRecord {
  orderType: RecoveryOrderType;
  orderId?: string | null;
  localState: RecoveryLocalState;
  backendStatus?: RecoveryBackendStatus | null;
  backendUpdatedAt?: string | null;
  idempotencyKey?: string | null;
  verified?: boolean;
}

export interface RecoveryPatch {
  orderId?: string;
  localState?: RecoveryLocalState;
  backendStatus?: RecoveryBackendStatus;
  /** The order row's updated_at for backendStatus; an older one than stored is ignored as stale. */
  backendUpdatedAt?: string | null;
  /** True when this patch comes from a fresh backend read/event (stamps lastVerifiedAt). */
  verified?: boolean;
}

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'cancelled', 'expired']);
const BACKEND_STATUSES: ReadonlySet<string> = new Set(['pending', 'accepted', 'in_progress', 'completed', 'cancelled', 'expired']);
const LOCAL_STATES: ReadonlySet<string> = new Set(['creating', 'accepting', 'active', 'cancelling']);
/** Recently cleared orders remembered per scope, so a late event can't recreate one. */
const MAX_CLEARED = 20;

export function isTerminalBackendStatus(status: string | null | undefined): boolean {
  return !!status && TERMINAL.has(status);
}

function scopePath(scope: RecoveryScope): string {
  return scope.role === 'customer' ? `customer:${scope.orderType}:${scope.authUserId}` : `driver:${scope.authUserId}`;
}

export function recordKey(scope: RecoveryScope): string {
  return `@2go/trip_recovery:${scopePath(scope)}`;
}

function clearedKey(scope: RecoveryScope): string {
  return `@2go/trip_recovery_cleared:${scopePath(scope)}`;
}

const isStringOrNull = (v: unknown) => v === null || typeof v === 'string';

/** Returns the record if it is well-formed, current-schema and belongs to `scope`; otherwise null. */
export function parseRecord(raw: string | null, scope: RecoveryScope): TripRecoveryRecord | null {
  if (raw == null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (r.schemaVersion !== TRIP_RECOVERY_SCHEMA_VERSION) return null;
  if (r.authUserId !== scope.authUserId || r.role !== scope.role) return null;
  if (r.orderType !== 'taxi' && r.orderType !== 'delivery') return null;
  if (scope.role === 'customer' && r.orderType !== scope.orderType) return null;
  if (typeof r.localState !== 'string' || !LOCAL_STATES.has(r.localState)) return null;
  if (r.backendStatus !== null && (typeof r.backendStatus !== 'string' || !BACKEND_STATUSES.has(r.backendStatus))) return null;
  if (!isStringOrNull(r.orderId) || !isStringOrNull(r.idempotencyKey) || !isStringOrNull(r.backendUpdatedAt)) return null;
  if (!isStringOrNull(r.lastVerifiedAt) || typeof r.createdAt !== 'string' || typeof r.updatedAt !== 'string') return null;
  if (typeof r.revision !== 'number' || !Number.isInteger(r.revision) || r.revision < 1) return null;
  // A record must point at something: an order, or a pending creation key.
  if (r.orderId === null && r.idempotencyKey === null) return null;
  return r as unknown as TripRecoveryRecord;
}

function matches(record: TripRecoveryRecord, match: RecordMatch): boolean {
  if (match.orderId !== undefined && record.orderId !== match.orderId) return false;
  if (match.idempotencyKey !== undefined && record.idempotencyKey !== match.idempotencyKey) return false;
  if (match.revision !== undefined && record.revision !== match.revision) return false;
  return true;
}

export interface TripRecoveryOptions {
  now?: () => Date;
  /** Called when a stored record had to be discarded (corrupt, outdated or foreign). */
  onDiscard?: (scope: RecoveryScope, reason: string) => void;
}

export function createTripRecovery(storage: KeyValueStorage, options: TripRecoveryOptions = {}) {
  const now = () => (options.now ? options.now() : new Date()).toISOString();

  // One queue per storage key: every read-modify-write for a scope runs to
  // completion before the next starts, so two writers can't interleave.
  const queues = new Map<string, Promise<unknown>>();
  function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return run;
  }

  /** Reads and validates; a bad record is removed. Storage failures read as "none" without deleting. */
  async function readRecord(scope: RecoveryScope): Promise<TripRecoveryRecord | null> {
    const key = recordKey(scope);
    let raw: string | null;
    try {
      raw = await storage.getItem(key);
    } catch {
      return null;
    }
    if (raw == null) return null;
    const record = parseRecord(raw, scope);
    if (!record) {
      options.onDiscard?.(scope, 'invalid or outdated record');
      try {
        await storage.removeItem(key);
      } catch {
        // Left in place; it will be discarded again on the next read.
      }
    }
    return record;
  }

  async function readCleared(scope: RecoveryScope): Promise<string[]> {
    try {
      const raw = await storage.getItem(clearedKey(scope));
      const list: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  async function writeRecord(scope: RecoveryScope, record: TripRecoveryRecord): Promise<boolean> {
    try {
      await storage.setItem(recordKey(scope), JSON.stringify(record));
      return true;
    } catch {
      return false;
    }
  }

  /** The record for this user and role, or null (missing, corrupt or outdated). */
  function get(scope: RecoveryScope): Promise<TripRecoveryRecord | null> {
    return serialize(recordKey(scope), () => readRecord(scope));
  }

  return {
    get,

    async has(scope: RecoveryScope): Promise<boolean> {
      return (await get(scope)) !== null;
    },

    /** True if this order's record was cleared after a verified terminal state. */
    async wasCleared(scope: RecoveryScope, orderId: string): Promise<boolean> {
      return (await readCleared(scope)).includes(orderId);
    },

    /**
     * Writes a new record (revision 1). Refuses to replace a record for a
     * different order or creation key unless `replace` is set -- callers set
     * it only after verifying the old one with the backend. Refuses an order
     * that was already cleared (a late event must not bring it back).
     */
    save(scope: RecoveryScope, input: NewRecoveryRecord, opts: { replace?: boolean } = {}): Promise<RecoveryWriteResult> {
      return serialize(recordKey(scope), async () => {
        const orderId = input.orderId ?? null;
        const idempotencyKey = input.idempotencyKey ?? null;
        if (orderId === null && idempotencyKey === null) return { ok: false, reason: 'not_found', record: null };
        if (scope.role === 'customer' && input.orderType !== scope.orderType) return { ok: false, reason: 'conflict', record: null };
        if (orderId && (await readCleared(scope)).includes(orderId)) return { ok: false, reason: 'cleared', record: null };

        const existing = await readRecord(scope);
        const sameTarget =
          !!existing &&
          ((orderId !== null && existing.orderId === orderId) ||
            (idempotencyKey !== null && existing.idempotencyKey === idempotencyKey));
        if (existing && !sameTarget && !opts.replace) return { ok: false, reason: 'conflict', record: existing };

        const stamp = now();
        const record: TripRecoveryRecord = {
          schemaVersion: TRIP_RECOVERY_SCHEMA_VERSION,
          authUserId: scope.authUserId,
          role: scope.role,
          orderType: input.orderType,
          orderId,
          localState: input.localState,
          backendStatus: input.backendStatus ?? null,
          backendUpdatedAt: input.backendUpdatedAt ?? null,
          idempotencyKey,
          createdAt: sameTarget && existing ? existing.createdAt : stamp,
          updatedAt: stamp,
          lastVerifiedAt: input.verified ? stamp : sameTarget && existing ? existing.lastVerifiedAt : null,
          revision: sameTarget && existing ? existing.revision + 1 : 1,
        };
        return (await writeRecord(scope, record))
          ? { ok: true, record }
          : { ok: false, reason: 'storage_error', record: existing };
      });
    },

    /**
     * Updates the record only if it still matches `match`. A backend status
     * older than the one stored (by the order's updated_at) is ignored, so a
     * late or replayed event never overwrites newer state.
     */
    update(scope: RecoveryScope, match: RecordMatch, patch: RecoveryPatch): Promise<RecoveryWriteResult> {
      return serialize(recordKey(scope), async () => {
        const existing = await readRecord(scope);
        if (!existing) return { ok: false, reason: 'not_found', record: null };
        if (!matches(existing, match)) return { ok: false, reason: 'conflict', record: existing };
        if (patch.orderId && patch.orderId !== existing.orderId && (await readCleared(scope)).includes(patch.orderId)) {
          return { ok: false, reason: 'cleared', record: existing };
        }

        const incoming = patch.backendUpdatedAt ? Date.parse(patch.backendUpdatedAt) : NaN;
        const stored = existing.backendUpdatedAt ? Date.parse(existing.backendUpdatedAt) : NaN;
        if (patch.backendStatus && !Number.isNaN(incoming) && !Number.isNaN(stored) && incoming < stored) {
          return { ok: false, reason: 'stale', record: existing };
        }

        const stamp = now();
        const record: TripRecoveryRecord = {
          ...existing,
          orderId: patch.orderId ?? existing.orderId,
          localState: patch.localState ?? existing.localState,
          backendStatus: patch.backendStatus ?? existing.backendStatus,
          backendUpdatedAt: patch.backendStatus ? (patch.backendUpdatedAt ?? existing.backendUpdatedAt) : existing.backendUpdatedAt,
          updatedAt: stamp,
          lastVerifiedAt: patch.verified ? stamp : existing.lastVerifiedAt,
          revision: existing.revision + 1,
        };
        return (await writeRecord(scope, record))
          ? { ok: true, record }
          : { ok: false, reason: 'storage_error', record: existing };
      });
    },

    /**
     * Removes the record after the backend VERIFIED it is finished: a
     * terminal status, or (for an assignment) that it is no longer ours.
     * The order id is remembered so a delayed event can't recreate it.
     */
    clearVerified(
      scope: RecoveryScope,
      match: RecordMatch & { orderId: string },
      verified: RecoveryBackendStatus | 'not_assigned'
    ): Promise<RecoveryWriteResult> {
      return serialize(recordKey(scope), async () => {
        if (verified !== 'not_assigned' && !isTerminalBackendStatus(verified)) {
          return { ok: false, reason: 'conflict', record: null };
        }
        const cleared = await readCleared(scope);
        if (!cleared.includes(match.orderId)) {
          try {
            await storage.setItem(clearedKey(scope), JSON.stringify([match.orderId, ...cleared].slice(0, MAX_CLEARED)));
          } catch {
            // The record is still removed below; only the late-event guard is lost.
          }
        }
        const existing = await readRecord(scope);
        if (!existing) return { ok: true, record: null };
        if (!matches(existing, match)) return { ok: false, reason: 'conflict', record: existing };
        try {
          await storage.removeItem(recordKey(scope));
          return { ok: true, record: null };
        } catch {
          return { ok: false, reason: 'storage_error', record: existing };
        }
      });
    },

    /**
     * Drops an intent the backend never turned into an order or assignment
     * (it rejected the request outright). Only valid while no order is
     * attached -- or, for a driver's accepting intent, when it rejected the
     * acceptance. No tombstone: nothing was created.
     */
    discardIntent(scope: RecoveryScope, match: RecordMatch): Promise<RecoveryWriteResult> {
      return serialize(recordKey(scope), async () => {
        const existing = await readRecord(scope);
        if (!existing) return { ok: true, record: null };
        if (!matches(existing, match)) return { ok: false, reason: 'conflict', record: existing };
        if (existing.localState !== 'creating' && existing.localState !== 'accepting') {
          return { ok: false, reason: 'conflict', record: existing };
        }
        try {
          await storage.removeItem(recordKey(scope));
          return { ok: true, record: null };
        } catch {
          return { ok: false, reason: 'storage_error', record: existing };
        }
      });
    },
  };
}

export type TripRecovery = ReturnType<typeof createTripRecovery>;
