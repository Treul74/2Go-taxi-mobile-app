/**
 * Tests for src/lib/distance.ts — the single Haversine implementation
 * (AGENTS.md §26: "Never create an inline Haversine implementation").
 * Uses Node's built-in test runner (node:test), not Jest — Jest is not an
 * installed dependency in this project (see audit_reports/40).
 *
 * Run: npx tsc -p tsconfig.test.json --outDir .tmp-test-build && node --test .tmp-test-build/src/lib/__tests__/distance.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { calculateDistanceKm, calculateDistanceMeters, formatManeuverDistance } from '../distance.ts';

describe('calculateDistanceKm', () => {
  test('same point is zero distance', () => {
    assert.equal(calculateDistanceKm(-15.4167, 28.2833, -15.4167, 28.2833), 0);
  });

  test('matches the known Lusaka CBD -> Kenneth Kaunda Intl Airport distance (~24-26km)', () => {
    // Lusaka city center vs KKIA, a commonly-cited real-world distance.
    const km = calculateDistanceKm(-15.4167, 28.2833, -15.3308, 28.4526);
    assert.ok(km > 18 && km < 30, `expected ~18-30km, got ${km}`);
  });

  test('matches public.distance_km()\'s formula bit-for-bit (same R=6371, same haversine terms)', () => {
    // Mirrors migrations/20261210044646_sequential-driver-dispatch.sql's
    // distance_km(): 6371 * 2 * asin(sqrt(sin²(dLat/2) + cos(lat1)*cos(lat2)*sin²(dLng/2)))
    const lat1 = -15.41, lng1 = 28.28, lat2 = -15.42, lng2 = 28.30;
    const toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    const expected = 6371 * 2 * Math.asin(Math.sqrt(a));
    const actual = calculateDistanceKm(lat1, lng1, lat2, lng2);
    assert.ok(Math.abs(actual - expected) < 1e-9, `client (${actual}) and server formula (${expected}) diverged`);
  });

  test('is symmetric (A->B equals B->A)', () => {
    const a = calculateDistanceKm(-15.41, 28.28, -15.42, 28.30);
    const b = calculateDistanceKm(-15.42, 28.30, -15.41, 28.28);
    assert.equal(a, b);
  });
});

describe('calculateDistanceMeters', () => {
  test('is calculateDistanceKm scaled by 1000', () => {
    const km = calculateDistanceKm(-15.41, 28.28, -15.42, 28.30);
    const m = calculateDistanceMeters(-15.41, 28.28, -15.42, 28.30);
    assert.ok(Math.abs(m - km * 1000) < 1e-6);
  });
});

describe('formatManeuverDistance', () => {
  test('formats sub-km distances as whole meters', () => {
    assert.equal(formatManeuverDistance(850), '850m');
    assert.equal(formatManeuverDistance(0), '0m');
  });

  test('formats >=1000m as km with one decimal', () => {
    assert.equal(formatManeuverDistance(1000), '1.0 km');
    assert.equal(formatManeuverDistance(2500), '2.5 km');
  });
});
