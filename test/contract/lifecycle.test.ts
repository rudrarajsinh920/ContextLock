// Pure lifecycle: capture, detect, revalidate. No storage; each step returns the Change to commit.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture } from '../../src/anchoring/anchor.ts';
import { addAssumption, applyObservation, emptySnapshot, evidenceIdOf, reanchor, revalidate, type Observation } from '../../src/contract/lifecycle.ts';
import { MAX_ASSUMPTIONS, type Actor, type Change, type ContractSnapshot } from '../../src/contract/model.ts';

const NOW = '2026-12-04T10:00:00.000Z';
const ALICE: Actor = { kind: 'user', accountId: 'acc-alice' };
const page = (days: string, extra = '') => `<h1>Refunds</h1><p>Window is ${days} days.</p>${extra}<h1>Other</h1><p>o</p>`;

function apply(snap: ContractSnapshot, change: Change): ContractSnapshot {
  const byId = new Map(snap.assumptions.map((a) => [a.id, a]));
  for (const a of change.assumptions) byId.set(a.id, a);
  return { contract: change.contract, assumptions: [...byId.values()] };
}

function withAssumption(body = page('30'), version = 3): ContractSnapshot {
  const r = addAssumption(emptySnapshot('10001', NOW), {
    id: 'a-1', text: 'Refund window is 30 days', actor: ALICE, expectedRev: 0,
    source: { kind: 'confluence-page', pageId: '123', pageVersion: version, anchor: capture(body, 'refunds') },
  }, NOW);
  assert.ok(r.ok);
  return apply(emptySnapshot('10001', NOW), r.value);
}

const observe = (body: string, version: number): Extract<Observation, { kind: 'page' }> => ({ kind: 'page', pageId: '123', version, status: 'current', body });

describe('addAssumption', () => {
  test('creates contract revision 1 with one audit event', () => {
    const snap = withAssumption();
    assert.equal(snap.contract.rev, 1);
    assert.equal(snap.assumptions[0]?.status, 'current');
  });

  test('writes an audit event with a deterministic id', () => {
    const r = addAssumption(emptySnapshot('10001', NOW), {
      id: 'a-1', text: 't', actor: ALICE, expectedRev: 0,
      source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor: capture(page('30'), 'refunds') },
    }, NOW);
    assert.ok(r.ok);
    assert.deepEqual(r.value.audit.map((e) => [e.id, e.action]), [['10001:1:0', 'assumption-added']]);
  });

  test('rejects empty text', () => {
    const r = addAssumption(emptySnapshot('10001', NOW), {
      id: 'a-1', text: '  ', actor: ALICE, expectedRev: 0,
      source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor: capture(page('30'), 'refunds') },
    }, NOW);
    assert.deepEqual(r, { ok: false, error: 'text-required' });
  });

  test('rejects a stale revision', () => {
    const snap = withAssumption();
    const r = addAssumption(snap, {
      id: 'a-2', text: 't', actor: ALICE, expectedRev: 0,
      source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor: capture(page('30'), 'refunds') },
    }, NOW);
    assert.deepEqual(r, { ok: false, error: 'stale-revision' });
  });

  test(`rejects more than ${MAX_ASSUMPTIONS} assumptions (keeps a commit within 25 operations)`, () => {
    let snap = emptySnapshot('10001', NOW);
    for (let i = 0; i < MAX_ASSUMPTIONS; i++) {
      const r = addAssumption(snap, {
        id: `a-${i}`, text: 't', actor: ALICE, expectedRev: snap.contract.rev,
        source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor: capture(page('30'), 'refunds') },
      }, NOW);
      assert.ok(r.ok);
      snap = apply(snap, r.value);
    }
    const over = addAssumption(snap, {
      id: 'a-x', text: 't', actor: ALICE, expectedRev: snap.contract.rev,
      source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor: capture(page('30'), 'refunds') },
    }, NOW);
    assert.deepEqual(over, { ok: false, error: 'too-many-assumptions' });
  });
});

describe('applyObservation: detection', () => {
  test('an irrelevant edit advances the observed version only', () => {
    const snap = withAssumption();
    const change = applyObservation(snap, observe(page('30').replace('<p>o</p>', '<p>o2</p>'), 4), NOW);
    assert.ok(change);
    const a = change.assumptions[0]!;
    assert.equal(a.status, 'current');
    assert.equal(a.lastObservedVersion, 4);
    assert.equal(a.source.pageVersion, 3, 'the human-checked version does not move');
    assert.deepEqual(change.audit.map((e) => e.action), ['change-ignored']);
  });

  test('a section edit needs revalidation with a word diff', () => {
    const change = applyObservation(withAssumption(), observe(page('14'), 4), NOW);
    const a = change!.assumptions[0]!;
    assert.equal(a.status, 'needs-revalidation');
    assert.equal(a.pending?.reason, 'section-changed');
    assert.deepEqual(a.pending?.diff.ops.filter((o) => o.op !== 'equal'), [{ op: 'delete', text: '30' }, { op: 'insert', text: '14' }]);
    assert.deepEqual(change!.audit.map((e) => e.action), ['change-detected']);
  });

  test('a duplicate event (same version) is a no-op', () => {
    assert.equal(applyObservation(withAssumption(), observe(page('14'), 3), NOW), null);
  });

  test('an out-of-order event (older version) is a no-op', () => {
    const snap = withAssumption();
    const newer = applyObservation(snap, observe(page('14'), 5), NOW)!;
    assert.equal(applyObservation(apply(snap, newer), observe(page('20'), 4), NOW), null);
  });

  test('a relocated section is not auto-advanced', () => {
    const moved = '<h1>Policy</h1><p>Window is 30 days.</p><h1>Other</h1><p>o</p>';
    const a = applyObservation(withAssumption(), observe(moved, 4), NOW)!.assumptions[0]!;
    assert.equal(a.status, 'needs-revalidation');
    assert.equal(a.pending?.reason, 'section-relocated');
  });

  test('an ambiguous match is not auto-advanced and has no candidate', () => {
    const dup = '<h1>X</h1><p>Window is 30 days.</p><h1>Y</h1><p>Window is 30 days.</p>';
    const a = applyObservation(withAssumption(), observe(dup, 4), NOW)!.assumptions[0]!;
    assert.equal(a.pending?.reason, 'section-ambiguous');
    assert.equal(a.pending?.candidate, undefined);
  });

  test('a missing section is anchor-lost', () => {
    const a = applyObservation(withAssumption(), observe('<h1>Other</h1><p>nothing alike</p>', 4), NOW)!.assumptions[0]!;
    assert.equal(a.pending?.reason, 'anchor-lost');
  });

  test('a lossy match (code indentation) asks a human instead of reporting current', () => {
    const code = (indent: string) => page('30', `<ac:plain-text-body><![CDATA[if x:\n${indent}run()]]></ac:plain-text-body>`);
    const snap = withAssumption(code('    '));
    const a = applyObservation(snap, observe(code('  '), 4), NOW)!.assumptions[0]!;
    assert.equal(a.status, 'needs-revalidation');
    assert.equal(a.pending?.reason, 'normalization-uncertain');
  });

  test('an unavailable page (404 or 403) makes a current assumption unverifiable, never current', () => {
    const change = applyObservation(withAssumption(), { kind: 'unavailable', pageId: '123' }, NOW)!;
    assert.equal(change.assumptions[0]?.status, 'unverifiable');
    assert.deepEqual(change.audit.map((e) => e.action), ['source-unavailable']);
  });

  test('an unverifiable assumption recovers when the page is readable and unchanged', () => {
    const snap = withAssumption();
    const lost = apply(snap, applyObservation(snap, { kind: 'unavailable', pageId: '123' }, NOW)!);
    const change = applyObservation(lost, observe(page('30'), 3), NOW)!;
    assert.equal(change.assumptions[0]?.status, 'current');
    assert.deepEqual(change.audit.map((e) => e.action), ['source-restored']);
  });

  test('a trashed page marks the source deleted and is never auto-cleared', () => {
    const snap = withAssumption();
    const del = apply(snap, applyObservation(snap, { ...observe(page('30'), 4), status: 'trashed' }, NOW)!);
    assert.equal(del.assumptions[0]?.status, 'source-deleted');
    assert.equal(applyObservation(del, observe(page('30'), 5), NOW), null);
  });

  test('an observation of another page is a no-op', () => {
    assert.equal(applyObservation(withAssumption(), { ...observe(page('14'), 4), pageId: '999' }, NOW), null);
  });

  test('later edits replace the pending diff (always compared with the pinned anchor)', () => {
    const snap = withAssumption();
    const first = apply(snap, applyObservation(snap, observe(page('14'), 4), NOW)!);
    const a = applyObservation(first, observe(page('7'), 5), NOW)!.assumptions[0]!;
    assert.equal(a.pending?.observedVersion, 5);
    assert.deepEqual(a.pending?.diff.ops.filter((o) => o.op !== 'equal'), [{ op: 'delete', text: '30' }, { op: 'insert', text: '7' }]);
  });
});

describe('revalidate', () => {
  const flagged = () => {
    const snap = withAssumption();
    return apply(snap, applyObservation(snap, observe(page('14'), 4), NOW)!);
  };

  test('still-valid re-pins the anchor to the observed version', () => {
    const snap = flagged();
    const r = revalidate(snap, { assumptionId: 'a-1', decision: 'still-valid', reason: 'Checked with finance', actor: ALICE, expectedRev: snap.contract.rev, evidenceId: evidenceIdOf(snap.assumptions[0]!) }, NOW);
    assert.ok(r.ok);
    const a = r.value.assumptions[0]!;
    assert.equal(a.status, 'current');
    assert.equal(a.source.pageVersion, 4);
    assert.equal(a.pending, undefined);
    assert.deepEqual(r.value.audit.map((e) => [e.action, e.fromVersion, e.toVersion, e.reason]), [['revalidated', 3, 4, 'Checked with finance']]);
  });

  test('requires a reason', () => {
    const snap = flagged();
    const r = revalidate(snap, { assumptionId: 'a-1', decision: 'still-valid', reason: ' ', actor: ALICE, expectedRev: snap.contract.rev }, NOW);
    assert.deepEqual(r, { ok: false, error: 'reason-required' });
  });

  test('rejects a stale revision', () => {
    const snap = flagged();
    const r = revalidate(snap, { assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', actor: ALICE, expectedRev: snap.contract.rev - 1 }, NOW);
    assert.deepEqual(r, { ok: false, error: 'stale-revision' });
  });

  test('cannot confirm an ambiguous match: there is nothing to pin', () => {
    const snap0 = withAssumption();
    const dup = '<h1>X</h1><p>Window is 30 days.</p><h1>Y</h1><p>Window is 30 days.</p>';
    const snap = apply(snap0, applyObservation(snap0, observe(dup, 4), NOW)!);
    const r = revalidate(snap, { assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', actor: ALICE, expectedRev: snap.contract.rev }, NOW);
    assert.deepEqual(r, { ok: false, error: 'nothing-to-confirm' });
  });

  test('cannot confirm a current assumption', () => {
    const snap = withAssumption();
    const r = revalidate(snap, { assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', actor: ALICE, expectedRev: snap.contract.rev }, NOW);
    assert.deepEqual(r, { ok: false, error: 'nothing-to-confirm' });
  });

  test('invalidated records a follow-up issue', () => {
    const snap = flagged();
    const r = revalidate(snap, { assumptionId: 'a-1', decision: 'invalidated', reason: 'Window shortened', followUpIssueKey: 'PAY-7', actor: ALICE, expectedRev: snap.contract.rev }, NOW);
    assert.ok(r.ok);
    assert.equal(r.value.assumptions[0]?.status, 'invalidated');
    assert.equal(r.value.assumptions[0]?.followUpIssueKey, 'PAY-7');
  });

  test('an unknown assumption is not-found', () => {
    const snap = flagged();
    const r = revalidate(snap, { assumptionId: 'nope', decision: 'invalidated', reason: 'x', actor: ALICE, expectedRev: snap.contract.rev }, NOW);
    assert.deepEqual(r, { ok: false, error: 'not-found' });
  });
});

describe('reanchor', () => {
  test('pins a new section and clears the pending change', () => {
    const snap0 = withAssumption();
    const snap = apply(snap0, applyObservation(snap0, { kind: 'unavailable', pageId: '123' }, NOW)!);
    const source = { kind: 'confluence-page' as const, pageId: '456', pageVersion: 2, anchor: capture(page('30'), 'other') };
    const r = reanchor(snap, { assumptionId: 'a-1', source, reason: 'Moved to the finance space', actor: ALICE, expectedRev: snap.contract.rev }, NOW);
    assert.ok(r.ok);
    const a = r.value.assumptions[0]!;
    assert.deepEqual([a.status, a.source.pageId, a.lastObservedVersion], ['current', '456', 2]);
    assert.deepEqual(r.value.audit.map((e) => e.action), ['re-anchored']);
  });
});
