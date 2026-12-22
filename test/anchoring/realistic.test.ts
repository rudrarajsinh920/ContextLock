// 25 realistic storage-format scenarios, ported from spikes/spike4 (v2 scored 25/25 there).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, check, sections } from '../../src/anchoring/anchor.ts';
import { SCENARIOS, SECTION_ORDER, V1 } from '../fixtures/storage-format.ts';

describe('realistic fixture page', () => {
  test('finds the 7 expected sections with stable heading paths', () => {
    assert.deepEqual(sections(V1).map((s) => s.key), [
      'overview',
      'overview > refund window',
      'overview > refund methods',
      'overview > api contract',
      'overview > approvals',
      'overview > approvals > eu',
      'overview > glossary',
    ]);
  });
});

for (const kind of ['noise', 'change', 'structure'] as const) {
  describe(`realistic ${kind} scenarios`, () => {
    for (const sc of SCENARIOS.filter((s) => s.kind === kind)) {
      test(`${sc.id}: ${sc.name} -> ${sc.anchor} is ${sc.expected}`, () => {
        const section = sections(V1)[SECTION_ORDER.indexOf(sc.anchor)];
        assert.ok(section, `section ${sc.anchor} not found`);
        const anchor = capture(V1, section.key, section.occurrence);

        const result = check(anchor, sc.mutate(V1));

        assert.equal(result.status, sc.expected);
      });
    }
  });
}
