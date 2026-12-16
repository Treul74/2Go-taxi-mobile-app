import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackoffRetry } from '../backoffRetry.ts';

test('doubles the wait up to the cap and keeps one retry pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const retry = createBackoffRetry(() => runs++, 10, 40);

  retry.schedule();
  retry.schedule(); // already pending: ignored
  assert.equal(retry.nextDelayMs, 20);
  t.mock.timers.tick(10);
  assert.equal(runs, 1);

  retry.schedule();
  t.mock.timers.tick(19);
  assert.equal(runs, 1);
  t.mock.timers.tick(1);
  assert.equal(runs, 2);

  retry.schedule();
  retry.schedule();
  assert.equal(retry.nextDelayMs, 40); // capped
});

test('reset cancels the pending retry and restarts at the minimum', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const retry = createBackoffRetry(() => runs++, 10, 40);
  retry.schedule();
  retry.reset();
  t.mock.timers.tick(100);
  assert.equal(runs, 0);
  assert.equal(retry.nextDelayMs, 10);
});
