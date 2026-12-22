// M13 polish: the Dashboard urgency order. Regression: a resolved-only issue (CTX-2) sorted above an issue that needs review (CTX-1)
// because 'resolved' is not in STATUS_SEVERITY, so indexOf returned -1, which is smaller than every real rank.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { compareUrgency, STATUS_SEVERITY, type ContractStatus } from '../../src/contract/model.ts';

const r = (key: string, contract: ContractStatus, needsReview = 0) => ({ key, contract, needsReview });
const order = (rows: ReturnType<typeof r>[]) => [...rows].sort(compareUrgency).map((x) => x.key);

describe('compareUrgency', () => {
  test('regression: resolved-only never outranks an issue that needs review', () => {
    assert.deepEqual(order([r('CTX-2', 'resolved'), r('CTX-1', 'needs-revalidation')]), ['CTX-1', 'CTX-2']);
  });

  test('every real status outranks resolved, and resolved outranks empty', () => {
    for (const s of STATUS_SEVERITY) assert.deepEqual(order([r('Z-1', 'resolved'), r('A-1', s)]), ['A-1', 'Z-1'], s);
    assert.deepEqual(order([r('A-1', 'empty'), r('Z-1', 'resolved')]), ['Z-1', 'A-1']);
  });

  test('worst status first, then more to review, then key in numeric order', () => {
    assert.deepEqual(
      order([r('P-10', 'current'), r('P-2', 'unverifiable'), r('P-9', 'needs-revalidation', 1), r('P-3', 'needs-revalidation', 4), r('P-1', 'invalidated')]),
      ['P-3', 'P-9', 'P-2', 'P-1', 'P-10'],
    );
    assert.deepEqual(order([r('P-10', 'current'), r('P-2', 'current')]), ['P-2', 'P-10']);
  });
});
