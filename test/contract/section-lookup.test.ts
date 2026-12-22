// M14.1b: the section-specific dependency lookup, and what the occurrence and change fields may disclose.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { capture } from '../../src/anchoring/anchor.ts';
import { getGraph, type GraphView, type SourceNode } from '../../src/contract/graph.ts';
import { addAssumption, applyObservation, emptySnapshot, resolve } from '../../src/contract/lifecycle.ts';
import type { Change } from '../../src/contract/model.ts';
import { assumptionViews, auditViews } from '../../src/contract/service.ts';
import { assumptionKey, MemoryContractStore, type ContractStore } from '../../src/contract/store.ts';
import { EntityContractStore } from '../../src/forge/store.ts';
import { decide, depsFor, EDITOR, NOW, READER, RESTRICTED_PAGE, SECRETS } from '../fixtures/dashboard-world.ts';
import { FakeKvs } from '../fixtures/fake-kvs.ts';

/** Two sections with one heading, then a third section. */
const body = (first = 'First rule.', second = 'Second rule.', other = 'Other text.') =>
  `<h1>Rules</h1><p>${first}</p><h1>Rules</h1><p>${second}</p><h1>Other</h1><p>${other}</p>`;

async function commit(store: ContractStore, change: Change | null): Promise<void> {
  assert.ok(change);
  assert.equal(await store.commit(change), 'committed');
}

async function pinSection(store: ContractStore, issueId: string, id: string, page: string, key: string, occurrence: number, html = body()) {
  const snap = (await store.get(issueId)) ?? emptySnapshot(issueId, NOW);
  const r = addAssumption(snap, { id, text: `Assumption ${issueId} ${id}`, expectedRev: snap.contract.rev, actor: { kind: 'user', accountId: 'acc-seed' },
    source: { kind: 'confluence-page', pageId: page, pageVersion: 3, anchor: capture(html, key, occurrence) } }, NOW);
  assert.ok(r.ok);
  await commit(store, r.value);
}

async function edit(store: ContractStore, issueId: string, page: string, html: string) {
  await commit(store, applyObservation((await store.get(issueId))!, { kind: 'page', pageId: page, version: 4, status: 'current', body: html }, NOW));
}

const unwrap = (r: ReturnType<typeof resolve>): Change => { assert.ok(r.ok); return r.value; };

const graph = async (store: ContractStore, issueKey: string, profile = EDITOR) => {
  const deps = depsFor(store, profile);
  const g = await getGraph(deps, { issueKey }) as GraphView;
  assert.ok(g.ok, JSON.stringify(g));
  return { g, deps };
};

describe('permissions: sectionOccurrence and changeDetected', () => {
  /** PAY-20 is pinned to occurrence 2 on the restricted page; `changed` leaves a detected, undecided change. */
  async function restricted(changed: boolean) {
    const store = new MemoryContractStore();
    const html = body('SECRET-FIRST', 'SECRET-SECOND');
    await pinSection(store, '10020', 'a-1', RESTRICTED_PAGE, 'rules', 2, html);
    if (changed) await edit(store, '10020', RESTRICTED_PAGE, body('SECRET-FIRST', 'SECRET-SECOND-CHANGED'));
    return store;
  }

  test('a restricted source gives a Reader no occurrence in the assumption view', async () => {
    const store = await restricted(true);
    const stored = await store.assumptionsOf('10020');
    assert.equal(stored[0]!.status, 'needs-revalidation', 'the fixture really has a detected change');
    const [view] = assumptionViews(stored, new Set(), new Map(), Date.parse(NOW));
    assert.equal(view!.sectionOccurrence, undefined);
    assert.equal(view!.status, 'unverifiable');
    assert.doesNotMatch(JSON.stringify([view, auditViews(await store.audit('10020'), stored, new Set())]), SECRETS);
  });

  test('a restricted source gives a Reader no source node, occurrence or change flag in the graph', async () => {
    const json = JSON.stringify((await graph(await restricted(true), 'PAY-20', READER)).g);
    for (const leak of ['"kind":"source"', 'sectionOccurrence', '"occurrence"', 'changeDetected', `:${RESTRICTED_PAGE}`, 'SECRET-']) {
      assert.ok(!json.includes(leak), leak);
    }
  });

  test('a Reader cannot tell whether a restricted section changed', async () => {
    const [before, after] = [await graph(await restricted(false), 'PAY-20', READER), await graph(await restricted(true), 'PAY-20', READER)];
    assert.deepEqual(after.g, before.g);
  });

  test('an Editor of the same world does see both fields', async () => {
    const { g } = await graph(await restricted(true), 'PAY-20');
    const s = g.nodes.find((n): n is SourceNode => n.kind === 'source')!;
    assert.deepEqual([s.occurrence, s.changeDetected], [2, true]);
  });
});

const authorized = (calls: { search: string[] }) => calls.search.filter((q) => q.startsWith('id in')).flatMap((q) => q.match(/\d+/g)!).sort();
const affects = (g: GraphView) => g.edges.filter((e) => e.kind === 'affects').map((e) => `${e.from} ${e.to} ${e.status}`).sort();

/** PAY-1 focus on Rules #1. PAY-2 shares it, PAY-10 is on Rules #2, PAY-7 on Other, HID-1 shares Rules #1. All on page 200. */
async function sections<S extends ContractStore = MemoryContractStore>(store: S = new MemoryContractStore() as ContractStore as S): Promise<S> {
  await pinSection(store, '10001', 'a-1', '200', 'rules', 1);
  await pinSection(store, '10002', 'a-1', '200', 'rules', 1);
  await pinSection(store, '10010', 'a-1', '200', 'rules', 2);
  await pinSection(store, '10007', 'a-1', '200', 'other', 1);
  await pinSection(store, '10006', 'a-1', '200', 'rules', 1);
  await store.markChecked('200', NOW); // never checked would read as overdue
  return store;
}

describe('section-specific dependency lookup', () => {
  test('only issues pinned to the focused section are sent to Jira and read', async () => {
    const { g, deps } = await graph(await sections(), 'PAY-1');
    assert.deepEqual(authorized(deps.calls), ['10002', '10006']);
    assert.deepEqual(affects(g), ['s:200:rules i:10002 current', 's:200:rules i:10006 current']);
  });

  test('duplicate headings: focus on occurrence 2 never looks up occurrence 1', async () => {
    const { g, deps } = await graph(await sections(), 'PAY-10');
    assert.deepEqual(authorized(deps.calls), []);
    assert.deepEqual(affects(g), []);
  });

  test('restricted sources and issues: a Reader gets neither the hidden issue nor any trace of it', async () => {
    const { g } = await graph(await sections(), 'PAY-1', READER);
    assert.deepEqual(affects(g), ['s:200:rules i:10002 current']);
    const without = new MemoryContractStore();
    await pinSection(without, '10001', 'a-1', '200', 'rules', 1);
    await pinSection(without, '10002', 'a-1', '200', 'rules', 1);
    await without.markChecked('200', NOW);
    assert.deepEqual(g, (await graph(without, 'PAY-1', READER)).g);
  });

  test('unrelated edit: no section reads as changed', async () => {
    const store = await sections();
    const html = body('First rule.', 'Second rule.', 'Edited text.');
    for (const id of ['10001', '10002']) await edit(store, id, '200', html);
    const { g } = await graph(store, 'PAY-1');
    assert.deepEqual(g.nodes.flatMap((n) => (n.kind === 'source' ? [n.changeDetected] : [])), [false]);
    assert.deepEqual(affects(g), ['s:200:rules i:10002 current', 's:200:rules i:10006 current']);
  });

  test('cross-issue: an open dependency reports its status, a resolved one stays as history', async () => {
    const store = await sections();
    await edit(store, '10002', '200', body('First rule, changed.'));
    assert.deepEqual(affects((await graph(store, 'PAY-1')).g), ['s:200:rules i:10002 needs-revalidation', 's:200:rules i:10006 current']);
    await decide(store, '10002', 'a-1', 'invalidated', 'No longer true');
    const snap = (await store.get('10002'))!;
    await commit(store, unwrap(resolve(snap, { assumptionId: 'a-1', kind: 'retired', reason: 'Removed', actor: { kind: 'user', accountId: 'acc-seed' }, expectedRev: snap.contract.rev }, NOW)));
    assert.deepEqual(affects((await graph(store, 'PAY-1')).g), ['s:200:rules i:10002 resolved', 's:200:rules i:10006 current']);
  });

  test('an unreadable record on a visible issue is disclosed; on a hidden issue it changes nothing', async () => {
    const clean = (await graph(await sections(), 'PAY-1', READER)).g;
    const corrupt = async (issueId: string) => {
      const store = await sections();
      const [a] = await store.assumptionsOf(issueId);
      store.writeRaw('assumption', assumptionKey(issueId, a!.id), JSON.stringify({ ...a, status: 'nonsense' }));
      return (await graph(store, 'PAY-1', READER)).g;
    };
    assert.equal((await corrupt('10002')).incomplete, true);
    assert.deepEqual(await corrupt('10006'), clean);
  });

  test('assumptionsForPage returns parsed records of one page, one window at a time', async () => {
    const store = new MemoryContractStore({ pageSize: 1 });
    await pinSection(store, '10001', 'a-1', '200', 'rules', 2);
    await pinSection(store, '10002', 'a-1', '200', 'other', 1);
    await pinSection(store, '10007', 'a-1', '300', 'other', 1);
    const got: string[] = [];
    let cursor: string | undefined;
    do {
      const p = await store.assumptionsForPage('200', cursor);
      assert.ok(p.assumptions.length <= 1);
      got.push(...p.assumptions.map((a) => `${a.issueId} ${a.source.anchor.key} ${a.source.anchor.occurrence}`));
      cursor = p.nextCursor;
    } while (cursor !== undefined);
    assert.deepEqual(got.sort(), ['10001 rules 2', '10002 other 1']);
  });
});

describe('a stored record that is not valid JSON, on the Forge adapter', () => {
  // The memory adapter cannot index such a record at all; Forge keeps the issueId and pageId attributes beside the JSON.
  async function view(corrupt?: string) {
    const kvs = new FakeKvs();
    const store = await sections(new EntityContractStore(kvs));
    if (corrupt) kvs.data.get('assumption')!.get(`${corrupt}:a-1`)!['json'] = '{"id":';
    return (await graph(store, 'PAY-1', READER)).g;
  }

  test('on a visible issue the answer says incomplete; on a hidden issue nothing changes', async () => {
    const clean = await view();
    assert.equal(clean.incomplete, false);
    assert.equal((await view('10002')).incomplete, true);
    assert.deepEqual(await view('10006'), clean);
  });
});
