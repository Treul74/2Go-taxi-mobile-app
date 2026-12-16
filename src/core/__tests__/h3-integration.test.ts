// Run with: node --test --experimental-strip-types src/core/__tests__/h3-integration.test.ts
//
// Tests the h3-js calls spatialEngine.ts wraps (getHex9/getNearbyHexes/
// getHexCenter), at resolution 9 (AGENTS.md §19: dispatch candidate search
// uses H3 at resolution 9). Imports h3-js directly rather than
// @/core/spatialEngine: that module's top-level `import '@/lib/polyfills'`
// is a path-alias specifier plain Node has no mapping for, and the module
// it resolves to exists only to patch TextEncoder/TextDecoder for Expo/RN --
// nothing this test needs. spatialEngine.ts's own functions are one-line
// wrappers (RESOLUTION locked to 9) around exactly these h3-js calls.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cellToLatLng, gridDisk, latLngToCell } from 'h3-js';

const RESOLUTION = 9;
// Lusaka, Zambia.
const LAT = -15.4167;
const LNG = 28.2833;

describe('H3 spatial indexing at resolution 9', () => {
  it('converts GPS coordinates to a stable hex9 index', () => {
    const hex9 = latLngToCell(LAT, LNG, RESOLUTION);
    assert.equal(typeof hex9, 'string');
    assert.ok(hex9.length > 0);
    assert.equal(latLngToCell(LAT, LNG, RESOLUTION), hex9, 'same coordinates must always map to the same cell');
  });

  it('a 1-ring (gridDisk radius 1) returns the center plus its 6 neighbors', () => {
    const hex9 = latLngToCell(LAT, LNG, RESOLUTION);
    const ring1 = gridDisk(hex9, 1);
    assert.equal(ring1.length, 7);
    assert.ok(ring1.includes(hex9), 'the center cell must be included in its own disk');
  });

  it('a 2-ring (gridDisk radius 2) returns 19 cells', () => {
    const hex9 = latLngToCell(LAT, LNG, RESOLUTION);
    assert.equal(gridDisk(hex9, 2).length, 19);
  });

  it('the cell center is within ~170m (resolution 9) of the original point', () => {
    const hex9 = latLngToCell(LAT, LNG, RESOLUTION);
    const [centerLat, centerLng] = cellToLatLng(hex9);
    // 1 degree of latitude is ~111km; resolution-9 hexagons are ~175m across.
    const approxMetersOff = Math.hypot(centerLat - LAT, centerLng - LNG) * 111_000;
    assert.ok(approxMetersOff < 200, `expected the hex center within ~200m, got ~${approxMetersOff.toFixed(1)}m`);
  });
});
