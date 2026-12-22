// Dependency graph read model. The Jira search and permission ports are fakes that behave as documented; these tests prove
// how ContextLock authorizes, redacts and builds the graph from stored records. Live behaviour is listed in the M12.4 report.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { getGraph, MAX_GRAPH_NODES, MAX_RELATED_ISSUES, parseFocus, type AssumptionNode, type GraphError, type GraphFocus, type GraphView, type SourceNode } from '../../src/contract/graph.ts';
import { revalidate } from '../../src/contract/lifecycle.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { buildWorld, depsFor, EDITOR, NOW, JIRA, OUTSIDER, PROFILES, READER, RESTRICTED_EDITOR, SECRETS, seedSupersession, pin, type Profile } from '../fixtures/dashboard-world.ts';

let store: MemoryContractStore;
before(async () => { store = await seedSupersession(await buildWorld()); });

const graph = async (p: Profile, focus: GraphFocus, s = store): Promise<GraphView | GraphError> => getGraph(depsFor(s, p), focus);
const ok = async (p: Profile, focus: GraphFocus, s = store): Promise<GraphView> => {
  const g = await graph(p, focus, s);
  assert.ok(g.ok, `${p.name} ${JSON.stringify(focus)}: ${JSON.stringify(g)}`);
  return g as GraphView;
};
const ids = (g: GraphView) => g.nodes.map((n) => n.id).sort();
const issueKeys = (g: GraphView) => g.nodes.flatMap((n) => (n.kind === 'issue' ? [n.key] : [])).sort();

/** Holds for every graph: edges join existing nodes, ids are unique, and a hidden leaf carries nothing. */
function wellFormed(g: GraphView): void {
  const set = new Set(g.nodes.map((n) => n.id));
  assert.equal(set.size, g.nodes.length, 'node ids are unique');
  for (const e of g.edges) assert.ok(set.has(e.from) && set.has(e.to), `edge ${e.id} joins existing nodes`);
  for (const n of g.nodes) if (n.kind === 'hidden') assert.deepEqual(Object.keys(n).sort(), ['id', 'kind']);
  assert.ok(g.nodes.length <= MAX_GRAPH_NODES);
}

describe('issue focus', () => {
  test('Editor: assumptions, sources and the issues pinned to the same section, all from stored records', async () => {
    const g = await ok(EDITOR, { issueKey: 'PAY-1' });
    wellFormed(g);
    assert.deepEqual(g.focus, { kind: 'issue', key: 'PAY-1' });
    assert.deepEqual(ids(g).filter((i) => i.startsWith('s:')), ['s:100:rules', 's:101:rules']);
    assert.deepEqual(ids(g).filter((i) => i.startsWith('a:')), ['a:10001:a-1', 'a:10001:a-2']);
    // Page 100 also holds PAY-2, PAY-5, PAY-10, HID-1 and PAY-20; page 101 holds PAY-20 as well.
    assert.deepEqual(issueKeys(g), ['HID-1', 'PAY-1', 'PAY-10', 'PAY-2', 'PAY-20', 'PAY-5']);
    const aff = g.edges.filter((e) => e.kind === 'affects');
    assert.ok(aff.every((e) => e.from.startsWith('s:') && e.to.startsWith('i:')));
    assert.equal(g.edges.find((e) => e.to === 'i:10005')?.status, 'resolved');
    assert.equal(g.truncated, false);
    assert.equal(g.incomplete, false);
  });

  test('pinned and latest observed versions and the requirement change come from the stored anchor and diff', async () => {
    const g = await ok(EDITOR, { issueKey: 'PAY-1' });
    const a2 = g.nodes.find((n) => n.id === 'a:10001:a-2') as AssumptionNode;
    assert.equal(a2.status, 'needs-revalidation');
    assert.equal(a2.pinnedVersion, 3);
    assert.equal(a2.observedVersion, 4);
    assert.equal(a2.pending?.reason, 'section-changed');
    assert.ok(a2.pending?.diff?.ops.some((o) => o.op !== 'equal'));
    const s = g.nodes.find((n) => n.id === 's:101:rules') as SourceNode;
    assert.deepEqual([s.pinnedVersions, s.latestObservedVersion], [[3], 4]);
  });

  test('supersession is an edge between two stored assumptions, with the history that closed it', async () => {
    const g = await ok(EDITOR, { issueKey: 'PAY-20' });
    wellFormed(g);
    assert.deepEqual(g.edges.filter((e) => e.kind === 'supersedes').map((e) => [e.from, e.to]), [['a:10020:a-1', 'a:10020:a-2']]);
    const old = g.nodes.find((n) => n.id === 'a:10020:a-1') as AssumptionNode;
    assert.equal(old.status, 'invalidated');
    assert.equal(old.resolution?.kind, 'superseded');
    assert.ok(old.history.some((h) => h.action === 'superseded'));
    assert.ok(old.history.some((h) => h.action === 'invalidated' && h.reason === 'Rule replaced'));
    // No supersession edge exists anywhere it was not recorded.
    assert.deepEqual((await ok(EDITOR, { issueKey: 'PAY-1' })).edges.filter((e) => e.kind === 'supersedes'), []);
  });

  test('Reader: no issue in a project they cannot browse, and no secret anywhere in the serialized response', async () => {
    const g = await ok(READER, { issueKey: 'PAY-1' });
    wellFormed(g);
    assert.ok(!issueKeys(g).includes('HID-1'));
    assert.ok(!SECRETS.test(JSON.stringify(g)));
  });

  test('a restricted source is an anonymous leaf, and issues behind it are not correlated', async () => {
    for (const p of [READER, RESTRICTED_EDITOR]) {
      const g = await ok(p, { issueKey: 'PAY-3' });
      wellFormed(g);
      assert.deepEqual(ids(g).filter((i) => i.startsWith('s:')), [], p.name);
      assert.deepEqual(ids(g).filter((i) => i.startsWith('h:')), ['h:10003:a-1'], p.name);
      assert.ok(!issueKeys(g).includes('PAY-4'), `${p.name}: PAY-4 shares the hidden page and must not be linked`);
      const a = g.nodes.find((n) => n.kind === 'assumption') as AssumptionNode;
      assert.equal(a.status, 'unverifiable');
      assert.equal(a.unverifiableReason, 'no-access');
      for (const k of ['pinnedVersion', 'observedVersion', 'checkedAt', 'pending'] as const) assert.equal(a[k], undefined, k);
      const text = JSON.stringify(g);
      assert.ok(!text.includes('"103"') && !text.includes('s:103') && !SECRETS.test(text), 'nothing about the restricted page');
      assert.ok(a.history.every((h) => h.reason === undefined && h.fromVersion === undefined), 'reasons and versions describe the source');
    }
  });

  test('an Editor who can read the page does see it, and the other issue pinned to it', async () => {
    const g = await ok(EDITOR, { issueKey: 'PAY-3' });
    assert.ok(ids(g).includes('s:103:rules'));
    assert.ok(issueKeys(g).includes('PAY-4'));
  });

  test('Outsider, a hidden issue and a missing issue all get the same answer', async () => {
    const hidden = await graph(READER, { issueKey: 'HID-1' });
    const missing = await graph(READER, { issueKey: 'PAY-999' });
    const outsider = await graph(OUTSIDER, { issueKey: 'PAY-1' });
    for (const r of [hidden, missing, outsider]) assert.deepEqual(r, { ok: false, error: 'not-found' });
  });

  test('every request is authorized again: the same account with no access gets nothing', async () => {
    assert.ok((await graph(EDITOR, { issueKey: 'PAY-1' })).ok);
    assert.deepEqual(await graph({ ...OUTSIDER, accountId: EDITOR.accountId }, { issueKey: 'PAY-1' }), { ok: false, error: 'not-found' });
  });

  test('every profile and focus yields a well formed graph that never mentions what it may not', async () => {
    for (const p of PROFILES) for (const key of ['PAY-1', 'PAY-2', 'PAY-3', 'PAY-4', 'PAY-5', 'PAY-7', 'PAY-10', 'PAY-20']) {
      const g = await graph(p, { issueKey: key });
      if (!g.ok) continue;
      wellFormed(g);
      if (!p.readable('103')) assert.ok(!JSON.stringify(g).includes('s:103'), `${p.name} ${key}`);
      if (!p.browse('HID')) assert.ok(!JSON.stringify(g).includes('HID'), `${p.name} ${key}`);
    }
  });
});

describe('source focus', () => {
  test('Editor sees every issue pinned to the page; Reader does not see the hidden project', async () => {
    const e = await ok(EDITOR, { pageId: '100' });
    wellFormed(e);
    assert.deepEqual(e.focus, { kind: 'source', pageId: '100' });
    assert.deepEqual(issueKeys(e), ['HID-1', 'PAY-1', 'PAY-10', 'PAY-2', 'PAY-20', 'PAY-5']);
    const r = await ok(READER, { pageId: '100' });
    assert.deepEqual(issueKeys(r), ['PAY-1', 'PAY-10', 'PAY-2', 'PAY-20', 'PAY-5']);
    assert.ok(!SECRETS.test(JSON.stringify(r)));
  });

  test('a page the viewer cannot read is not found, and says nothing about whether it is pinned', async () => {
    assert.deepEqual(await graph(READER, { pageId: '103' }), { ok: false, error: 'not-found' });
    assert.deepEqual(await graph(READER, { pageId: '424242' }), { ok: false, error: 'not-found' });
    assert.deepEqual(await graph(OUTSIDER, { pageId: '100' }), { ok: false, error: 'not-found' });
    assert.ok((await graph(EDITOR, { pageId: '103' })).ok);
  });

  test('only the assumptions on that page are shown', async () => {
    const g = await ok(EDITOR, { pageId: '101' });
    assert.deepEqual(ids(g).filter((i) => i.startsWith('a:')), ['a:10001:a-2', 'a:10020:a-1']);
  });
});

describe('failure and limits', () => {
  test('Jira unavailable is forbidden, a transient failure is transient, never a smaller graph', async () => {
    const f = (kind: 'unavailable' | 'transient') => ({ override: () => ({ kind, httpStatus: 503 }) as never });
    assert.deepEqual(await getGraph(depsFor(store, EDITOR, f('unavailable')), { issueKey: 'PAY-1' }), { ok: false, error: 'forbidden' });
    assert.deepEqual(await getGraph(depsFor(store, EDITOR, f('transient')), { issueKey: 'PAY-1' }), { ok: false, error: 'transient' });
  });

  test('many issues on one section are capped, and the cap is reported', async () => {
    const big = await buildWorld();
    const extra = Array.from({ length: 60 }, (_, i) => ({ id: String(30000 + i), key: `BIG-${i + 1}`, summary: 'x', project: 'BIG', jiraStatus: 'To Do' }));
    for (const e of extra) await pin(big, e.id, 'a-1', 'Shared rule', '100');
    const deps = depsFor(big, EDITOR, {
      override: (jql) => {
        const m = /^id in \(([\d,]+)\)/.exec(jql);
        if (!m) return undefined;
        const wanted = new Set(m[1]!.split(','));
        return { kind: 'ok', issues: [...JIRA, ...extra].filter((i) => wanted.has(i.id)) };
      },
    });
    const g = (await getGraph(deps, { issueKey: 'PAY-2' })) as GraphView;
    assert.ok(g.ok);
    wellFormed(g);
    assert.equal(g.truncated, true);
    assert.ok(g.nodes.filter((n) => n.kind === 'issue' && !n.focus).length <= MAX_RELATED_ISSUES);
  });
});

describe('flags reveal nothing about records the viewer cannot see', () => {
  test('hidden issues pinning the same section, even past the index scan limit, change nothing the Reader receives', async () => {
    const plain = await seedSupersession(await buildWorld(5));
    const crowded = await seedSupersession(await buildWorld(5));
    for (let i = 0; i < 60; i++) await pin(crowded, String(40000 + i), 'a-1', 'Shared rule', '100'); // ids Jira does not return to this user
    const a = await getGraph(depsFor(plain, READER), { issueKey: 'PAY-2' });
    const b = await getGraph(depsFor(crowded, READER), { issueKey: 'PAY-2' });
    assert.ok(a.ok && b.ok);
    assert.equal(JSON.stringify(b), JSON.stringify(a), 'identical response with or without hidden records');
    assert.equal((b as GraphView).truncated, false);
    assert.equal((b as GraphView).incomplete, false);
    const s1 = await getGraph(depsFor(plain, READER), { pageId: '100' });
    const s2 = await getGraph(depsFor(crowded, READER), { pageId: '100' });
    assert.equal(JSON.stringify(s2), JSON.stringify(s1));
  });

  test('a failed Jira batch while looking up related issues is reported as incomplete', async () => {
    const big = await buildWorld();
    const extra = Array.from({ length: 160 }, (_, i) => ({ id: String(50000 + i), key: `BIG-${i + 1}`, summary: 'x', project: 'BIG', jiraStatus: 'To Do' }));
    for (const e of extra) await pin(big, e.id, 'a-1', 'Shared rule', '100');
    let idBatches = 0;
    const deps = depsFor(big, EDITOR, {
      override: (jql) => {
        const q = /^id in \(([\d,]+)\)/.exec(jql);
        if (!q) return undefined;
        if (++idBatches === 2) return { kind: 'transient', httpStatus: 503 } as never;
        const wanted = new Set(q[1]!.split(','));
        return { kind: 'ok', issues: [...JIRA, ...extra].filter((i) => wanted.has(i.id)) };
      },
    });
    const g = (await getGraph(deps, { issueKey: 'PAY-2' })) as GraphView;
    assert.ok(g.ok);
    assert.ok(idBatches >= 2, 'the test must reach a second batch');
    assert.equal(g.incomplete, true);
  });

  test('a spent time budget stops further reads and says the answer is incomplete', async () => {
    let n = 0;
    const clock = () => (n++ === 0 ? 0 : 60_000);
    const g = await getGraph(depsFor(store, EDITOR, { clock }), { issueKey: 'PAY-2' });
    assert.ok(g.ok);
    assert.equal((g as GraphView).incomplete, true);
    assert.equal((g as GraphView).nodes.some((n2) => n2.kind === 'issue' && !n2.focus), false, 'no related issue was read');
  });
});

describe('focus parsing', () => {
  test('exactly one of issueKey or pageId, both validated', () => {
    assert.deepEqual(parseFocus({ issueKey: ' pay-1 ' }), { issueKey: 'PAY-1' });
    assert.deepEqual(parseFocus({ pageId: '123' }), { pageId: '123' });
    for (const bad of [{}, { issueKey: 'PAY-1', pageId: '1' }, { issueKey: 'PAY' }, { issueKey: 'PAY-1" OR 1=1' }, { issueKey: 5 }, { pageId: '12a' }, { pageId: '' }, { pageId: 5 }, { pageId: '1'.repeat(21) }]) {
      assert.equal(parseFocus(bad as never), null, JSON.stringify(bad));
    }
  });
});

describe('follow-up issue key', () => {
  const invalidate = async () => {
    const s = await buildWorld();
    const snap = (await s.get('10001'))!;
    const r = revalidate(snap, { assumptionId: 'a-1', decision: 'invalidated', reason: 'Wrong', followUpIssueKey: 'SEC-9', actor: { kind: 'user', accountId: 'acc-seed' }, expectedRev: snap.contract.rev }, NOW);
    assert.ok(r.ok);
    assert.equal(await s.commit(r.value), 'committed');
    return s;
  };
  const assumptionOf = (g: GraphView) => g.nodes.find((n): n is AssumptionNode => n.kind === 'assumption' && n.id === 'a:10001:a-1');

  test('is not returned when Jira hides that issue from the caller', async () => {
    const g = await getGraph(depsFor(await invalidate(), EDITOR), { issueKey: 'PAY-1' });
    assert.ok(g.ok);
    assert.equal(assumptionOf(g as GraphView)?.status, 'invalidated', 'the invalidation is still shown');
    assert.ok(!JSON.stringify(g).includes('SEC-9'));
  });

  test('is returned when Jira lets the caller browse that issue', async () => {
    const deps = depsFor(await invalidate(), EDITOR);
    const seen = { ...deps, jira: { ...deps.jira, getIssue: async (k: string) => (k === 'SEC-9' ? { kind: 'issue' as const, id: '10099', key: 'SEC-9' } : { kind: 'unavailable' as const, httpStatus: 404 }) } };
    const g = await getGraph(seen, { issueKey: 'PAY-1' });
    assert.ok(g.ok);
    assert.equal(assumptionOf(g as GraphView)?.followUpIssueKey, 'SEC-9');
  });
});
