import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EXCERPT_LIMIT } from '../../src/anchoring/anchor.ts';
import { excerptDiff } from '../../src/contract/diff.ts';

describe('excerptDiff', () => {
  test('marks the changed word', () => {
    assert.deepEqual(excerptDiff('Refund window is 30 days', 'Refund window is 14 days').ops, [
      { op: 'equal', text: 'Refund window is' },
      { op: 'delete', text: '30' },
      { op: 'insert', text: '14' },
      { op: 'equal', text: 'days' },
    ]);
  });

  test('handles an empty side', () => {
    assert.deepEqual(excerptDiff('a b', '').ops, [{ op: 'delete', text: 'a b' }]);
    assert.deepEqual(excerptDiff('', 'a b').ops, [{ op: 'insert', text: 'a b' }]);
  });

  test('reports identical excerpts instead of an empty diff', () => {
    const d = excerptDiff('same text', 'same text');
    assert.equal(d.identical, true);
    assert.deepEqual(d.ops, [{ op: 'equal', text: 'same text' }]);
  });

  test('flags a truncated excerpt, so a change past the limit is not shown as "no difference"', () => {
    const long = 'w '.repeat(EXCERPT_LIMIT).slice(0, EXCERPT_LIMIT);
    const d = excerptDiff(long, long);
    assert.equal(d.identical, true);
    assert.equal(d.truncated, true);
  });

  test('a short excerpt is not truncated', () => {
    assert.equal(excerptDiff('a', 'b').truncated, false);
  });

  test('falls back to a whole replacement for very long inputs and stays fast', () => {
    const a = Array.from({ length: 5000 }, (_, i) => `a${i}`).join(' ');
    const b = Array.from({ length: 5000 }, (_, i) => `b${i}`).join(' ');
    const started = performance.now();
    const d = excerptDiff(a, b);
    assert.ok(performance.now() - started < 500);
    assert.deepEqual(d.ops.map((o) => o.op), ['delete', 'insert']);
  });
});
