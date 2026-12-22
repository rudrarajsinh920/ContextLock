// In-memory store: same limits as the Custom Entity Store transaction (shared validator),
// JSON round-trip, validation on read. Mocked: it does NOT prove Forge storage behavior.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture } from '../../src/anchoring/anchor.ts';
import { addAssumption, applyObservation, emptySnapshot, evidenceIdOf, revalidate } from '../../src/contract/lifecycle.ts';
import type { Actor, Change } from '../../src/contract/model.ts';
import { MemoryContractStore, StorageLimitError, validateChange } from '../../src/contract/store.ts';
import { InvalidRecordError } from '../../src/contract/validate.ts';

const NOW = '2026-12-04T10:00:00.000Z';
const ALICE: Actor = { kind: 'user', accountId: 'acc-alice' };
const BOB: Actor = { kind: 'user', accountId: 'acc-bob' };
const body = (days: string) => `<h1>Refunds</h1><p>Window is ${days} days.</p>`;

function create(issueId = '10001', pageId = '123', id = 'a-1'): Change {
  const r = addAssumption(emptySnapshot(issueId, NOW), {
    id, text: 'Refund window is 30 days', actor: ALICE, expectedRev: 0,
    source: { kind: 'confluence-page', pageId, pageVersion: 3, anchor: capture(body('30'), 'refunds') },
  }, NOW);
  assert.ok(r.ok);
  return r.value;
}

describe('MemoryContractStore', () => {
  test('commits a new contract and reads it back', async () => {
    const store = new MemoryContractStore();
    assert.equal(await store.commit(create()), 'committed');
    const snap = await store.get('10001');
    assert.equal(snap?.contract.rev, 1);
    assert.equal(snap?.assumptions[0]?.id, 'a-1');
    assert.deepEqual((await store.audit('10001')).map((e) => e.action), ['assumption-added']);
  });

  test('returns null for an issue without a contract', async () => {
    assert.equal(await new MemoryContractStore().get('10001'), null);
  });

  test('a second create on the same issue is a stale revision', async () => {
    const store = new MemoryContractStore();
    await store.commit(create());
    assert.equal(await store.commit(create()), 'stale-revision');
  });

  test('concurrent revalidation: exactly one commit wins and the audit grows by one', async () => {
    const store = new MemoryContractStore();
    await store.commit(create());
    const flagged = applyObservation((await store.get('10001'))!, { kind: 'page', pageId: '123', version: 4, status: 'current', body: body('14') }, NOW)!;
    await store.commit(flagged);

    // Both users load the same snapshot before either saves.
    const s1 = (await store.get('10001'))!;
    const s2 = (await store.get('10001'))!;
    const auditBefore = (await store.audit('10001')).length;
    const r1 = revalidate(s1, { assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', actor: ALICE, expectedRev: s1.contract.rev, evidenceId: evidenceIdOf(s1.assumptions[0]!) }, NOW);
    const r2 = revalidate(s2, { assumptionId: 'a-1', decision: 'invalidated', reason: 'no', actor: BOB, expectedRev: s2.contract.rev }, NOW);
    assert.ok(r1.ok && r2.ok);

    const outcomes = await Promise.all([store.commit(r1.value), store.commit(r2.value)]);
    assert.deepEqual([...outcomes].sort(), ['committed', 'stale-revision']);
    assert.equal((await store.audit('10001')).length, auditBefore + 1);
    assert.equal((await store.get('10001'))?.assumptions[0]?.status, 'current');
  });

  test('a failed commit writes nothing (all or nothing)', async () => {
    const store = new MemoryContractStore();
    await store.commit(create());
    const stale = { ...create(), assumptions: [{ ...create().assumptions[0]!, text: 'changed' }] };
    assert.equal(await store.commit(stale), 'stale-revision');
    assert.equal((await store.get('10001'))?.assumptions[0]?.text, 'Refund window is 30 days');
    assert.equal((await store.audit('10001')).length, 1);
  });

  test('pages the reverse lookup by page id', async () => {
    const store = new MemoryContractStore({ pageSize: 2 });
    for (const issue of ['10001', '10002', '10003']) await store.commit(create(issue));
    await store.commit(create('10004', '999'));
    const first = await store.issuesForPage('123');
    assert.equal(first.issueIds.length, 2);
    assert.ok(first.nextCursor);
    const second = await store.issuesForPage('123', first.nextCursor);
    assert.deepEqual([...first.issueIds, ...second.issueIds].sort(), ['10001', '10002', '10003']);
    assert.equal(second.nextCursor, undefined);
  });

  test('a corrupted stored assumption raises a typed error on read', async () => {
    const store = new MemoryContractStore();
    await store.commit(create());
    store.writeRaw('assumption', '10001:a-1', JSON.stringify({ id: 'a-1', status: 'current' }));
    await assert.rejects(store.get('10001'), InvalidRecordError);
  });

  test('unparseable JSON raises a typed error on read', async () => {
    const store = new MemoryContractStore();
    await store.commit(create());
    store.writeRaw('contract', '10001', '{not json');
    await assert.rejects(store.get('10001'), InvalidRecordError);
  });
});

describe('validateChange (shared with the Forge adapter)', () => {
  test('accepts a normal change', () => {
    assert.doesNotThrow(() => validateChange(create()));
  });

  test('rejects more than 25 operations', () => {
    const c = create();
    const audit = Array.from({ length: 24 }, (_, i) => ({ ...c.audit[0]!, id: `10001:1:${i}` }));
    assert.throws(() => validateChange({ ...c, audit }), StorageLimitError);
  });

  test('rejects a key used twice in one transaction', () => {
    const c = create();
    assert.throws(() => validateChange({ ...c, audit: [c.audit[0]!, c.audit[0]!] }), StorageLimitError);
  });

  test('rejects a key outside the documented key pattern', () => {
    const c = create();
    assert.throws(() => validateChange({ ...c, assumptions: [{ ...c.assumptions[0]!, id: 'a/1' }] }), StorageLimitError);
  });

  test('rejects a contract revision that does not follow the expected one', () => {
    const c = create();
    assert.throws(() => validateChange({ ...c, contract: { ...c.contract, rev: 5 } }), StorageLimitError);
  });

  test('rejects a record that would not pass validation on read', () => {
    const c = create();
    assert.throws(() => validateChange({ ...c, assumptions: [{ ...c.assumptions[0]!, status: 'needs-revalidation' }] }), InvalidRecordError);
  });
});

describe('source check times (MemoryContractStore)', () => {
  test('records and reads the last successful check per page; unknown pages are absent', async () => {
    const store = new MemoryContractStore();
    await store.markChecked('123', '2026-12-04T10:00:00.000Z');
    await store.markChecked('123', '2026-12-04T11:00:00.000Z');
    assert.deepEqual(await store.checkedAt(['123', '456']), new Map([['123', '2026-12-04T11:00:00.000Z']]));
  });
});
