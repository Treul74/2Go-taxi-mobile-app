// Run with: node --test --experimental-strip-types src/lib/__tests__/tripRecovery.test.ts
// (plain node:test — tripRecovery.ts is a pure module; storage is injected.)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createTripRecovery,
  recordKey,
  TRIP_RECOVERY_SCHEMA_VERSION,
  type KeyValueStorage,
  type RecoveryScope,
} from '../tripRecovery.ts';

/** In-memory AsyncStorage stand-in; every call yields to the event loop so writers can interleave. */
function memoryStorage(opts: { failGet?: boolean; failSet?: boolean } = {}) {
  const data = new Map<string, string>();
  const tick = () => new Promise((r) => setTimeout(r, Math.random() * 3));
  const storage: KeyValueStorage = {
    async getItem(key) {
      await tick();
      if (opts.failGet) throw new Error('read failed');
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      await tick();
      if (opts.failSet) throw new Error('write failed');
      data.set(key, value);
    },
    async removeItem(key) {
      await tick();
      data.delete(key);
    },
  };
  return { storage, data };
}

const taxi: RecoveryScope = { authUserId: 'user-1', role: 'customer', orderType: 'taxi' };
const delivery: RecoveryScope = { authUserId: 'user-1', role: 'customer', orderType: 'delivery' };
const driver: RecoveryScope = { authUserId: 'user-1', role: 'driver' };

describe('tripRecovery', () => {
  it('saves and reads a record with all required fields', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    const result = await recovery.save(taxi, { orderType: 'taxi', localState: 'creating', idempotencyKey: 'k1' });
    assert.equal(result.ok, true);
    const record = await recovery.get(taxi);
    assert.ok(record);
    assert.equal(record.schemaVersion, TRIP_RECOVERY_SCHEMA_VERSION);
    assert.equal(record.authUserId, 'user-1');
    assert.equal(record.role, 'customer');
    assert.equal(record.orderType, 'taxi');
    assert.equal(record.orderId, null);
    assert.equal(record.localState, 'creating');
    assert.equal(record.backendStatus, null);
    assert.equal(record.lastVerifiedAt, null);
    assert.ok(record.createdAt && record.updatedAt);
    assert.equal(await recovery.has(taxi), true);
  });

  it('keeps Driver, Customer-Taxi and Customer-Delivery records isolated', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(driver, { orderType: 'taxi', orderId: 'order-d', localState: 'accepting' });
    await recovery.save(taxi, { orderType: 'taxi', orderId: 'order-t', localState: 'active' });
    await recovery.save(delivery, { orderType: 'delivery', orderId: 'order-x', localState: 'active' });
    assert.equal((await recovery.get(driver))?.orderId, 'order-d');
    assert.equal((await recovery.get(taxi))?.orderId, 'order-t');
    assert.equal((await recovery.get(delivery))?.orderId, 'order-x');
    assert.notEqual(recordKey(driver), recordKey(taxi));
    // A customer scope refuses a record of the other order type.
    const wrong = await recovery.save(taxi, { orderType: 'delivery', orderId: 'order-y', localState: 'active' }, { replace: true });
    assert.equal(wrong.ok, false);
  });

  it('discards corrupted, outdated and foreign records safely', async () => {
    const { storage, data } = memoryStorage();
    const discarded: string[] = [];
    const recovery = createTripRecovery(storage, { onDiscard: (_s, reason) => discarded.push(reason) });

    data.set(recordKey(taxi), '{not json');
    assert.equal(await recovery.get(taxi), null);
    assert.equal(data.has(recordKey(taxi)), false);

    await recovery.save(taxi, { orderType: 'taxi', orderId: 'o1', localState: 'active' });
    const stored = JSON.parse(data.get(recordKey(taxi))!);
    data.set(recordKey(taxi), JSON.stringify({ ...stored, schemaVersion: 0 }));
    assert.equal(await recovery.get(taxi), null);

    data.set(recordKey(taxi), JSON.stringify({ ...stored, authUserId: 'someone-else' }));
    assert.equal(await recovery.get(taxi), null);

    data.set(recordKey(taxi), JSON.stringify({ ...stored, localState: 'teleporting' }));
    assert.equal(await recovery.get(taxi), null);
    assert.equal(discarded.length, 4);
  });

  it('refuses to replace a record for a different order unless told to', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(driver, { orderType: 'taxi', orderId: 'o1', localState: 'active' });
    const conflict = await recovery.save(driver, { orderType: 'taxi', orderId: 'o2', localState: 'accepting' });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.ok === false && conflict.reason, 'conflict');
    assert.equal((await recovery.get(driver))?.orderId, 'o1');

    const same = await recovery.save(driver, { orderType: 'taxi', orderId: 'o1', localState: 'active', backendStatus: 'in_progress' });
    assert.equal(same.ok && same.record?.revision, 2);

    const replaced = await recovery.save(driver, { orderType: 'taxi', orderId: 'o2', localState: 'accepting' }, { replace: true });
    assert.equal(replaced.ok && replaced.record?.orderId, 'o2');
  });

  it('attaches the order id to a creation intent only when the key matches', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(delivery, { orderType: 'delivery', localState: 'creating', idempotencyKey: 'key-A' });
    const wrongKey = await recovery.update(delivery, { idempotencyKey: 'key-B', orderId: null }, { orderId: 'o9', localState: 'active' });
    assert.equal(wrongKey.ok, false);
    const attached = await recovery.update(
      delivery,
      { idempotencyKey: 'key-A', orderId: null },
      { orderId: 'o9', localState: 'active', backendStatus: 'pending', verified: true }
    );
    assert.equal(attached.ok, true);
    const record = await recovery.get(delivery);
    assert.equal(record?.orderId, 'o9');
    assert.equal(record?.localState, 'active');
    assert.ok(record?.lastVerifiedAt);
  });

  it('ignores a backend status older than the one stored', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(taxi, { orderType: 'taxi', orderId: 'o1', localState: 'active' });
    await recovery.update(taxi, { orderId: 'o1' }, { backendStatus: 'in_progress', backendUpdatedAt: '2026-12-15T10:05:00Z' });
    const late = await recovery.update(taxi, { orderId: 'o1' }, { backendStatus: 'pending', backendUpdatedAt: '2026-12-15T10:00:00Z' });
    assert.equal(late.ok === false && late.reason, 'stale');
    assert.equal((await recovery.get(taxi))?.backendStatus, 'in_progress');
    const newer = await recovery.update(taxi, { orderId: 'o1' }, { backendStatus: 'accepted', backendUpdatedAt: '2026-12-15T10:06:00Z' });
    assert.equal(newer.ok, true);
  });

  it('serializes concurrent writes so none is lost', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(driver, { orderType: 'taxi', orderId: 'o1', localState: 'active' });
    await Promise.all(
      Array.from({ length: 20 }, () => recovery.update(driver, { orderId: 'o1' }, { backendStatus: 'accepted' }))
    );
    assert.equal((await recovery.get(driver))?.revision, 21);
  });

  it('refuses an update aimed at an older revision', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(driver, { orderType: 'taxi', orderId: 'o1', localState: 'active' });
    await recovery.update(driver, { orderId: 'o1' }, { backendStatus: 'in_progress' }); // revision 2
    const outdated = await recovery.update(driver, { orderId: 'o1', revision: 1 }, { backendStatus: 'accepted' });
    assert.equal(outdated.ok, false);
    assert.equal((await recovery.get(driver))?.backendStatus, 'in_progress');
  });

  it('clears only on a verified terminal status, and a cleared order cannot come back', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(taxi, { orderType: 'taxi', orderId: 'o1', localState: 'active' });

    const notTerminal = await recovery.clearVerified(taxi, { orderId: 'o1' }, 'accepted');
    assert.equal(notTerminal.ok, false);
    assert.equal(await recovery.has(taxi), true);

    const cleared = await recovery.clearVerified(taxi, { orderId: 'o1' }, 'completed');
    assert.equal(cleared.ok, true);
    assert.equal(await recovery.has(taxi), false);
    assert.equal(await recovery.wasCleared(taxi, 'o1'), true);

    // A delayed event for the finished order must not recreate it.
    const late = await recovery.save(taxi, { orderType: 'taxi', orderId: 'o1', localState: 'active' }, { replace: true });
    assert.equal(late.ok === false && late.reason, 'cleared');
    assert.equal(await recovery.has(taxi), false);
  });

  it('only discards unconfirmed intents, never an active trip', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(driver, { orderType: 'taxi', orderId: 'o1', localState: 'active', backendStatus: 'accepted' });
    const refused = await recovery.discardIntent(driver, { orderId: 'o1' });
    assert.equal(refused.ok, false);
    assert.equal(await recovery.has(driver), true);

    await recovery.save(driver, { orderType: 'taxi', orderId: 'o2', localState: 'accepting' }, { replace: true });
    const dropped = await recovery.discardIntent(driver, { orderId: 'o2' });
    assert.equal(dropped.ok, true);
    assert.equal(await recovery.has(driver), false);
  });

  it('never expires an accepted trip because of its age', async () => {
    const { storage } = memoryStorage();
    let now = new Date('2026-12-15T10:00:00Z');
    const recovery = createTripRecovery(storage, { now: () => now });
    await recovery.save(driver, { orderType: 'delivery', orderId: 'o1', localState: 'active', backendStatus: 'accepted' });
    now = new Date('2027-03-01T00:00:00Z'); // months later
    const record = await recovery.get(driver);
    assert.equal(record?.orderId, 'o1');
    assert.equal(record?.backendStatus, 'accepted');
  });

  it('treats storage failures as "unknown", never as a reason to delete', async () => {
    const write = memoryStorage({ failSet: true });
    const failing = createTripRecovery(write.storage);
    const result = await failing.save(taxi, { orderType: 'taxi', orderId: 'o1', localState: 'active' });
    assert.equal(result.ok === false && result.reason, 'storage_error');

    const read = memoryStorage({ failGet: true });
    read.data.set(recordKey(taxi), '{"kept":true}');
    const unreadable = createTripRecovery(read.storage);
    assert.equal(await unreadable.get(taxi), null);
    assert.equal(read.data.has(recordKey(taxi)), true);
  });

  it('rejects a record that points at nothing', async () => {
    const { storage } = memoryStorage();
    const recovery = createTripRecovery(storage);
    const result = await recovery.save(taxi, { orderType: 'taxi', localState: 'creating' });
    assert.equal(result.ok, false);
    assert.equal(await recovery.has(taxi), false);
  });

  it('stores no personal details', async () => {
    const { storage, data } = memoryStorage();
    const recovery = createTripRecovery(storage);
    await recovery.save(taxi, { orderType: 'taxi', orderId: 'o1', localState: 'active', backendStatus: 'pending' });
    const keys = Object.keys(JSON.parse(data.get(recordKey(taxi))!)).sort();
    assert.deepEqual(keys, [
      'authUserId', 'backendStatus', 'backendUpdatedAt', 'createdAt', 'idempotencyKey', 'lastVerifiedAt',
      'localState', 'orderId', 'orderType', 'revision', 'role', 'schemaVersion', 'updatedAt',
    ]);
  });
});
