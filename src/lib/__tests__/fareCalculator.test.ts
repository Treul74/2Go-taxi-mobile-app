/**
 * Tests for src/lib/fareCalculator.ts. Fare calculation itself does not live
 * here (see that file's header comment) — it is computed only by the server
 * (public.calculate_fare_breakdown(), via the orders triggers). This file
 * only has formatCurrency left in it; that is all there is to unit-test
 * client-side for "fare calculation" without a live database.
 * Uses Node's built-in test runner (node:test), not Jest (see distance.test.ts).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { formatCurrency } from '../fareCalculator.ts';

describe('formatCurrency', () => {
  test('formats whole kwacha with two decimals and a K prefix', () => {
    assert.equal(formatCurrency(50), 'K50.00');
  });

  test('rounds to two decimals', () => {
    assert.equal(formatCurrency(12.345), 'K12.35');
    assert.equal(formatCurrency(12.344), 'K12.34');
  });

  test('handles zero', () => {
    assert.equal(formatCurrency(0), 'K0.00');
  });
});
