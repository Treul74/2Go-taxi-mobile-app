// Run with: node --test --experimental-strip-types src/lib/__tests__/formatAddress.test.ts
// (plain node:test -- no extra dependency; formatAddress.ts is a pure module.)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatDisplayAddress, formatShortAddress, extractPlusCode } from '../formatAddress.ts';

describe('formatDisplayAddress', () => {
  describe('Specific place names (Priority 1)', () => {
    it('should show specific place name from searched location', () => {
      assert.equal(formatDisplayAddress('Royal Kutachika Lodge, Zambezi, Zambia'), 'Royal Kutachika Lodge');
    });

    it('should show hotel name', () => {
      assert.equal(formatDisplayAddress('Radisson Blu Hotel, Lusaka, Zambia'), 'Radisson Blu Hotel');
    });

    it('should show mall name', () => {
      assert.equal(formatDisplayAddress('Manda Hill Mall, Lusaka'), 'Manda Hill Mall');
    });

    it('should show street name', () => {
      assert.equal(formatDisplayAddress('Cairo Road, Lusaka, Zambia'), 'Cairo Road');
    });

    it('should show restaurant name', () => {
      assert.equal(formatDisplayAddress('Ocean Basket Restaurant, Kitwe'), 'Ocean Basket Restaurant');
    });

    it('should show street address with number', () => {
      assert.equal(formatDisplayAddress('123 Independence Avenue, Lusaka'), '123 Independence Avenue');
    });
  });

  describe('Generic locations with Plus Code (Priority 2)', () => {
    it('should remove Plus Code when city and country exist', () => {
      assert.equal(formatDisplayAddress('F432+J4C, Zambezi, Zambia'), 'Zambezi, Zambia');
    });

    it('should remove Plus Code when only city exists', () => {
      assert.equal(formatDisplayAddress('8FVC9G8F+5V, Lusaka'), 'Lusaka');
    });

    it('should remove Plus Code with city and province', () => {
      assert.equal(formatDisplayAddress('MQRG+2H, Kitwe, Copperbelt'), 'Kitwe, Copperbelt');
    });
  });

  describe('Plus Code only - map pick without name (Priority 3)', () => {
    it('should keep Plus Code when it is the only identifier', () => {
      assert.equal(formatDisplayAddress('F432+J4C'), 'F432+J4C');
    });

    it('should keep Plus Code with long format', () => {
      assert.equal(formatDisplayAddress('8FVC9G8F+5V'), '8FVC9G8F+5V');
    });

    it('should show Plus Code when picked on map without specific name', () => {
      assert.equal(formatDisplayAddress('F432+J4C'), 'F432+J4C');
    });
  });

  describe('No Plus Code', () => {
    it('should show just the specific place when a generic part follows it', () => {
      // Same Priority 1 rule as 'should show street name' above: 'Road'
      // makes the first part specific, so the generic 'Lusaka' is dropped.
      assert.equal(formatDisplayAddress('Cairo Road, Lusaka'), 'Cairo Road');
    });

    it('should return single location name unchanged', () => {
      assert.equal(formatDisplayAddress('Manda Hill Mall'), 'Manda Hill Mall');
    });

    it('should show just the specific street address when generic parts follow it', () => {
      assert.equal(formatDisplayAddress('123 Independence Avenue, Lusaka, Zambia'), '123 Independence Avenue');
    });
  });

  describe('Edge cases and cleanup', () => {
    it('should clean up multiple commas', () => {
      assert.equal(formatDisplayAddress('F432+J4C,,,Lusaka'), 'Lusaka');
    });

    it('should clean up extra spaces', () => {
      assert.equal(formatDisplayAddress('  F432+J4C  ,  Lusaka  '), 'Lusaka');
    });

    it('should handle empty string', () => {
      assert.equal(formatDisplayAddress(''), '');
    });

    it('should handle whitespace only', () => {
      assert.equal(formatDisplayAddress('   '), '');
    });

    it('should remove leading comma', () => {
      assert.equal(formatDisplayAddress(', Lusaka, Zambia'), 'Lusaka, Zambia');
    });

    it('should remove trailing comma', () => {
      assert.equal(formatDisplayAddress('Lusaka, Zambia,'), 'Lusaka, Zambia');
    });

    it('should clean up multiple spaces between words', () => {
      // 'Road' makes the first part a specific place name (Priority 1), so
      // -- consistent with 'should show street name' above -- the generic
      // 'Lusaka' part is dropped, not appended.
      assert.equal(formatDisplayAddress('Cairo    Road,   Lusaka'), 'Cairo Road');
    });
  });

  describe('Multiple Plus Codes', () => {
    it('should remove all Plus Codes when place name exists', () => {
      assert.equal(formatDisplayAddress('F432+J4C, 8FVC9G8F+5V, Lusaka'), 'Lusaka');
    });
  });

  describe('Real-world Zambian addresses', () => {
    it('should show specific lodge name', () => {
      assert.equal(formatDisplayAddress('Royal Kutachika Lodge, Zambezi, Zambia'), 'Royal Kutachika Lodge');
    });

    it('should format generic Lusaka address', () => {
      assert.equal(formatDisplayAddress('8FVC9G8F+5V, Lusaka, Zambia'), 'Lusaka, Zambia');
    });

    it('should format Livingstone address correctly', () => {
      assert.equal(formatDisplayAddress('F432+J4C, Livingstone, Southern Province'), 'Livingstone, Southern Province');
    });

    it('should show Victoria Falls Hotel specifically', () => {
      assert.equal(formatDisplayAddress('Victoria Falls Hotel, Livingstone'), 'Victoria Falls Hotel');
    });

    it('should show Levy Mall specifically', () => {
      assert.equal(formatDisplayAddress('Levy Junction Mall, Lusaka'), 'Levy Junction Mall');
    });
  });
});

describe('extractPlusCode', () => {
  it('should extract Plus Code from full address', () => {
    assert.equal(extractPlusCode('F432+J4C, Zambezi, Zambia'), 'F432+J4C');
  });

  it('should extract Plus Code from address with specific place', () => {
    assert.equal(extractPlusCode('Royal Kutachika Lodge, F432+J4C, Zambezi'), 'F432+J4C');
  });

  it('should return empty string when no Plus Code', () => {
    assert.equal(extractPlusCode('Lusaka, Zambia'), '');
  });

  it('should handle Plus Code only', () => {
    assert.equal(extractPlusCode('8FVC9G8F+5V'), '8FVC9G8F+5V');
  });
});

describe('formatShortAddress', () => {
  it('should return first part of address', () => {
    assert.equal(formatShortAddress('Zambezi, Zambia'), 'Zambezi');
  });

  it('should return specific place name', () => {
    assert.equal(formatShortAddress('Royal Kutachika Lodge, Zambezi, Zambia'), 'Royal Kutachika Lodge');
  });

  it('should remove Plus Code and return first part', () => {
    assert.equal(formatShortAddress('F432+J4C, Zambezi, Zambia'), 'Zambezi');
  });

  it('should return single word address', () => {
    assert.equal(formatShortAddress('Lusaka'), 'Lusaka');
  });

  it('should handle Plus Code only', () => {
    assert.equal(formatShortAddress('F432+J4C'), 'F432+J4C');
  });

  it('should handle empty string', () => {
    assert.equal(formatShortAddress(''), '');
  });

  it('should return full place name if no comma', () => {
    assert.equal(formatShortAddress('Manda Hill Mall'), 'Manda Hill Mall');
  });
});

