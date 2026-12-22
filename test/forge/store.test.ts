// Custom Entity Store adapter against a small fake of the @forge/kvs client. The fake follows the
// documented semantics (all-or-nothing transactions, attribute conditions, paged index queries).
// Mocked: it does NOT prove live Forge storage behavior. Unverified live: the create path's
// NOT_EXISTS condition on a missing key, and the condition-failure error shape.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture } from '../../src/anchoring/anchor.ts';
import { addAssumption, applyObservation, emptySnapshot, resolve, revalidate } from '../../src/contract/lifecycle.ts';
import type { Change } from '../../src/contract/model.ts';
import { StorageLimitError } from '../../src/contract/store.ts';
import { InvalidRecordError } from '../../src/contract/validate.ts';
import { EntityContractStore, type KvsClient } from '../../src/forge/store.ts';

const NOW = '2026-12-05T10:00:00.000Z';
const body = (days: string) => `<h1>Refunds</h1><p>Window is ${days} days.</p>`;

function create(issueId = '10001', pageId = '123', id = 'a-1'): Change {
  const r = addAssumption(emptySnapshot(issueId, NOW), {
    id, text: 'Refund window is 30 days', actor: { kind: 'user', accountId: 'acc-alice' }, expectedRev: 0,
    source: { kind: 'confluence-page', pageId, pageVersion: 3, anchor: capture(body('30'), 'refunds') },
  }, NOW);
  assert.ok(r.ok);
  return r.value;
}

type Row = Record<string, unknown>;
type Clause = { property?: PropertyKey; condition: string; values: unknown[] };

/** Fake @forge/kvs client: entities as maps, documented condition and paging semantics. */
class FakeKvs implements KvsClient {
  readonly data = new Map<string, Map<string, Row>>();
  failNext: Error | null = null;
  /** Applies the transaction, then throws: a write whose acknowledgement was lost. */
  loseAckNext = false;
  transactions = 0;

  private table(name: string) {
    if (!this.data.has(name)) this.data.set(name, new Map());
    return this.data.get(name)!;
  }

  entity<T>(name: string) {
    const table = this.table(name);
    return {
      get: async (key: string) => table.get(key) as T | undefined,
      query: () => ({
        index: (index: string, opts?: { partition?: unknown[] }) => {
          let where: Clause | undefined;
          let cursor = 0;
          let limit = 10;
          const q = {
            where(c: Clause) { where = c; return q; },
            cursor(c: string) { cursor = Number(c); return q; },
            limit(n: number) { limit = n; return q; },
            async getMany() {
              const attr = index === 'by-issue' ? 'issueId' : index;
              const sortBy = index === 'by-issue' ? 'rev' : attr;
              const rows = [...table].filter(([, v]) => (opts?.partition ? v[attr] === opts.partition[0] : true)
                && (where ? v[attr] === where.values[0] : true))
                .sort(([ka, a], [kb, b]) => String(a[sortBy]).localeCompare(String(b[sortBy]), 'en', { numeric: true }) || ka.localeCompare(kb));
              const page = rows.slice(cursor, cursor + limit).map(([key, value]) => ({ key, value: value as T }));
              return cursor + limit < rows.length ? { results: page, nextCursor: String(cursor + limit) } : { results: page };
            },
          };
          return q;
        },
      }),
    };
  }

  transact() {
    const ops: { key: string; value: Row; entityName: string; conditions?: { filters(): Clause[] } }[] = [];
    const tx = {
      set: (key: string, value: unknown, entity?: { entityName: string; conditions?: { filters(): Clause[] } }) => {
        ops.push({ key, value: value as Row, entityName: entity!.entityName, ...(entity?.conditions ? { conditions: entity.conditions } : {}) });
        return tx;
      },
      execute: async () => {
        this.transactions++;
        if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
        for (const op of ops) {
          const existing = this.table(op.entityName).get(op.key);
          for (const c of op.conditions?.filters() ?? []) {
            const ok = c.condition === 'NOT_EXISTS' ? existing?.[c.property as string] === undefined
              : c.condition === 'EQUAL_TO' ? existing?.[c.property as string] === c.values[0] : false;
            if (!ok) throw new Error('The transaction was cancelled: condition not met');
          }
        }
        for (const op of ops) this.table(op.entityName).set(op.key, op.value);
        if (this.loseAckNext) { this.loseAckNext = false; throw new Error('socket hang up'); }
      },
    };
    return tx;
  }
}

describe('EntityContractStore (Custom Entity Store adapter)', () => {
  test('creates a contract in one transaction and reads it back with its audit events', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    assert.equal(await store.commit(create()), 'committed');
    assert.equal(kvs.transactions, 1);
    const snap = await store.get('10001');
    assert.equal(snap?.contract.rev, 1);
    assert.equal(snap?.assumptions[0]?.id, 'a-1');
    assert.deepEqual((await store.audit('10001')).map((e) => e.action), ['assumption-added']);
  });

  test('indexed attributes are written next to the record, as the manifest declares them', async () => {
    const kvs = new FakeKvs();
    await new EntityContractStore(kvs).commit(create());
    assert.deepEqual(Object.keys(kvs.data.get('contract')!.get('10001')!).sort(), ['json', 'rev']);
    assert.deepEqual(Object.keys(kvs.data.get('assumption')!.get('10001:a-1')!).sort(), ['issueId', 'json', 'pageId']);
    assert.equal(kvs.data.get('assumption')!.get('10001:a-1')!['pageId'], '123');
  });

  test('a second create on the same issue is a stale revision and writes nothing', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    await store.commit(create());
    assert.equal(await store.commit(create('10001', '123', 'a-2')), 'stale-revision');
    assert.equal(kvs.data.get('assumption')!.size, 1);
  });

  test('an update against an old revision is a stale revision', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    await store.commit(create());
    const snap = (await store.get('10001'))!;
    const change = applyObservation(snap, { kind: 'unavailable', pageId: '123' }, NOW)!;
    const rival = applyObservation(snap, { kind: 'unavailable', pageId: '123' }, '2026-12-05T10:05:00.000Z')!;
    assert.equal(await store.commit(change), 'committed');
    assert.equal(await store.commit(rival), 'stale-revision');
    assert.equal((await store.get('10001'))?.contract.rev, 2);
  });

  test('a storage failure that is not a revision conflict is rethrown, never reported as stale', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    kvs.failNext = new Error('RATE_LIMIT_EXCEEDED');
    await assert.rejects(store.commit(create()), /RATE_LIMIT_EXCEEDED/);
  });

  test('a write that landed but lost its acknowledgement is reported as committed, not stale', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    kvs.loseAckNext = true;
    assert.equal(await store.commit(create()), 'committed');
  });

  test('when the revision re-read itself fails, the original storage error is rethrown', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    kvs.failNext = new Error('RATE_LIMIT_EXCEEDED');
    kvs.entity = () => { throw new Error('read failed'); };
    await assert.rejects(store.commit(create()), /RATE_LIMIT_EXCEEDED/);
  });

  test('transaction limits are checked before anything is sent', async () => {
    const kvs = new FakeKvs();
    const change = create();
    change.audit = Array.from({ length: 30 }, (_, i) => ({ ...change.audit[0]!, id: `10001:1:${i}` }));
    await assert.rejects(new EntityContractStore(kvs).commit(change), StorageLimitError);
    assert.equal(kvs.transactions, 0);
  });

  test('issuesForPage and anchoredPages follow cursors across pages', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs, { pageSize: 1 });
    await store.commit(create('10001', '123'));
    await store.commit(create('10002', '123'));
    await store.commit(create('10003', '456'));
    const issues: string[] = [];
    let cursor: string | undefined;
    do { const p = await store.issuesForPage('123', cursor); issues.push(...p.issueIds); cursor = p.nextCursor; } while (cursor);
    assert.deepEqual(issues.sort(), ['10001', '10002']);
    const pages: string[] = [];
    do { const p = await store.anchoredPages(cursor); pages.push(...p.pageIds); cursor = p.nextCursor; } while (cursor);
    assert.deepEqual([...new Set(pages)].sort(), ['123', '456']);
  });

  test('a corrupted stored record is rejected on read, never shown as current', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    await store.commit(create());
    kvs.data.get('assumption')!.get('10001:a-1')!['json'] = '{"id":"a-1"';
    await assert.rejects(store.get('10001'), InvalidRecordError);
  });
});

describe('source check times (EntityContractStore)', () => {
  test('writes one source row per page and reads it back; malformed rows count as never checked', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    await store.markChecked('123', NOW);
    assert.deepEqual(kvs.data.get('source')!.get('123'), { checkedAt: NOW });
    kvs.data.get('source')!.set('456', { checkedAt: 'yesterday' });
    assert.deepEqual(await store.checkedAt(['123', '456', '789']), new Map([['123', NOW]]));
  });
});

describe('EntityContractStore: resolving an invalidated assumption (M9.6)', () => {
  const alice = { kind: 'user', accountId: 'acc-alice' } as const;

  /** a-1 and a-2 pinned, a-1 invalidated: revision 3. */
  async function seeded() {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs);
    assert.equal(await store.commit(create('10001', '123', 'a-1')), 'committed');
    const two = addAssumption((await store.get('10001'))!, {
      id: 'a-2', text: 'Refunds are allowed for 14 days', actor: alice, expectedRev: 1,
      source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor: capture(body('30'), 'refunds') },
    }, NOW);
    assert.ok(two.ok);
    assert.equal(await store.commit(two.value), 'committed');
    const inv = revalidate((await store.get('10001'))!, { assumptionId: 'a-1', decision: 'invalidated', reason: 'Policy changed', actor: alice, expectedRev: 2 }, NOW);
    assert.ok(inv.ok);
    assert.equal(await store.commit(inv.value), 'committed');
    return { kvs, store };
  }
  const resolution = (snap: NonNullable<Awaited<ReturnType<EntityContractStore['get']>>>, reason = 'Gone', by: { kind: 'user'; accountId: string } = alice) =>
    resolve(snap, { assumptionId: 'a-1', kind: 'retired', reason, actor: by, expectedRev: snap.contract.rev }, '2026-12-12T11:00:00.000Z');

  test('a resolve is one transaction of 3 operations: contract with its revision condition, the assumption, one audit event', async () => {
    const { kvs, store } = await seeded();
    const before = kvs.transactions;
    const r = resolution((await store.get('10001'))!);
    assert.ok(r.ok);
    assert.equal(await store.commit(r.value), 'committed');
    assert.equal(kvs.transactions - before, 1);
    const snap = (await store.get('10001'))!;
    assert.equal(snap.contract.rev, 4);
    assert.equal(snap.assumptions.find((a) => a.id === 'a-1')?.resolution?.kind, 'retired');
    assert.equal(snap.assumptions.find((a) => a.id === 'a-2')?.resolution, undefined);
    const events = await store.audit('10001');
    assert.deepEqual(events.slice(-2).map((e) => [e.id, e.action]), [['10001:3:0', 'invalidated'], ['10001:4:0', 'retired']]);
  });

  test('two resolves from the same revision: the second is stale and the stored state is the first one', async () => {
    const { store } = await seeded();
    const snap = (await store.get('10001'))!;
    const first = resolution(snap, 'First');
    const second = resolution(snap, 'Second', { kind: 'user', accountId: 'acc-bob' });
    assert.ok(first.ok && second.ok);
    assert.equal(await store.commit(first.value), 'committed');
    assert.equal(await store.commit(second.value), 'stale-revision');
    assert.equal((await store.get('10001'))?.assumptions.find((a) => a.id === 'a-1')?.resolution?.by, 'acc-alice');
    assert.equal((await store.audit('10001')).filter((e) => e.action === 'retired').length, 1);
  });

  test('a lost acknowledgement is recognised as committed, and replaying the same change writes nothing new', async () => {
    const { kvs, store } = await seeded();
    const r = resolution((await store.get('10001'))!);
    assert.ok(r.ok);
    kvs.loseAckNext = true;
    assert.equal(await store.commit(r.value), 'committed');
    assert.equal(await store.commit(r.value), 'committed', 'an identical replay lands on the stored change');
    assert.equal((await store.audit('10001')).filter((e) => e.action === 'retired').length, 1);
  });

  test('a record that carries an invalid resolution is refused before any transaction runs', async () => {
    const { kvs, store } = await seeded();
    const r = resolution((await store.get('10001'))!);
    assert.ok(r.ok);
    const broken = { ...r.value, assumptions: [{ ...r.value.assumptions[0]!, status: 'current' as const }] };
    const before = kvs.transactions;
    await assert.rejects(store.commit(broken), InvalidRecordError);
    assert.equal(kvs.transactions, before);
  });

  test('the manifest storage declaration is unchanged: resolution lives inside the json attribute', async () => {
    const { kvs, store } = await seeded();
    const r = resolution((await store.get('10001'))!);
    assert.ok(r.ok);
    await store.commit(r.value);
    assert.deepEqual(Object.keys(kvs.data.get('assumption')!.get('10001:a-1')!).sort(), ['issueId', 'json', 'pageId']);
    assert.deepEqual(Object.keys(kvs.data.get('audit')!.get('10001:4:0')!).sort(), ['issueId', 'json', 'rev']);
  });
});

describe('assumptionsForPage (EntityContractStore)', () => {
  test('parses the records of one page across cursors; a bad record is reported by issue id, not thrown', async () => {
    const kvs = new FakeKvs();
    const store = new EntityContractStore(kvs, { pageSize: 1 });
    await store.commit(create('10001', '123'));
    await store.commit(create('10002', '123'));
    await store.commit(create('10003', '456'));
    kvs.data.get('assumption')!.get('10002:a-1')!['json'] = '{"id":';
    const got: string[] = [];
    const unreadable: string[] = [];
    let cursor: string | undefined;
    do {
      const p = await store.assumptionsForPage('123', cursor);
      got.push(...p.assumptions.map((a) => a.issueId));
      unreadable.push(...p.unreadable);
      cursor = p.nextCursor;
    } while (cursor !== undefined);
    assert.deepEqual([got, unreadable], [['10001'], ['10002']]);
  });
});
