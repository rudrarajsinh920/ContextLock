// M13 polish: Confluence titles on source nodes, and the difference between a historical version and an active risk.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { addAssumption, applyObservation, emptySnapshot, resolve } from '../../src/contract/lifecycle.ts';
import { capture } from '../../src/anchoring/anchor.ts';
import { getGraph, type GraphView, type SourceNode } from '../../src/contract/graph.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { sourceChanged, historicalVersions, pageLabel, sourceVersionLine } from '../../src/ui/graph-model.ts';
import { buildWorld, decide, depsFor, EDITOR, NOW, READER, SECRETS, pin, seedSupersession, type Profile } from '../fixtures/dashboard-world.ts';

const withTitles = (store: MemoryContractStore, p: Profile, asked: string[][] = []) => ({
  ...depsFor(store, p),
  confluence: { async getPageTitles(ids: string[]) { asked.push(ids); return new Map(ids.map((i) => [i, `Title of ${i}`])); } },
});
const sources = (g: GraphView) => g.nodes.filter((n): n is SourceNode => n.kind === 'source');

/** PAY-20 pins "Old rule" to page 100 at v3, then "New rule" to the same section at v4. The old one is superseded. */
async function sameSectionSupersession() {
  const store = await buildWorld();
  await pin(store, '10020', 'a-1', 'Old rule', '100', 3);
  await pin(store, '10020', 'a-2', 'New rule', '100', 4);
  await decide(store, '10020', 'a-1', 'invalidated', 'Rule replaced');
  const snap = (await store.get('10020'))!;
  const r = resolve(snap, { assumptionId: 'a-1', kind: 'superseded', supersededBy: 'a-2', reason: 'Replaced', actor: { kind: 'user', accountId: 'acc-seed' }, expectedRev: snap.contract.rev }, NOW);
  if (!r.ok) throw new Error(r.error);
  assert.equal(await store.commit(r.value), 'committed');
  return store;
}

describe('Confluence page titles on source nodes', () => {
  test('titles are fetched as the viewer, once, for the pages of the source nodes only', async () => {
    const store = await seedSupersession(await buildWorld());
    const asked: string[][] = [];
    const g = await getGraph(withTitles(store, EDITOR, asked), { issueKey: 'PAY-1' }) as GraphView;
    assert.ok(g.ok);
    assert.equal(asked.length, 1);
    assert.deepEqual([...asked[0]!].sort(), sources(g).map((s) => s.pageId).sort());
    for (const s of sources(g)) assert.equal(s.pageTitle, `Title of ${s.pageId}`);
  });

  test('a restricted page is never asked for, so its title cannot leak', async () => {
    const store = await buildWorld();
    const asked: string[][] = [];
    const g = await getGraph(withTitles(store, READER, asked), { issueKey: 'PAY-3' });
    if (g.ok) assert.doesNotMatch(JSON.stringify(g), SECRETS);
    assert.ok(!asked.flat().includes('103'));
  });

  test('without a confluence dependency, or when the lookup fails, the node has no title and the page id is the label', async () => {
    const store = await buildWorld();
    const plain = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-1' }) as GraphView;
    assert.ok(sources(plain).every((s) => s.pageTitle === undefined && pageLabel(s) === `Page ${s.pageId}`));
    const failing = await getGraph({ ...depsFor(store, EDITOR), confluence: { getPageTitles: async () => { throw new Error('boom'); } } }, { issueKey: 'PAY-1' }) as GraphView;
    assert.ok(failing.ok && sources(failing).every((s) => s.pageTitle === undefined));
  });
});

describe('historical version versus active risk', () => {
  test('regression: a superseded older assumption on the same section does not make the source look changed', async () => {
    const store = await sameSectionSupersession();
    const g = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-20' }) as GraphView;
    assert.ok(g.ok);
    const s = sources(g).find((x) => x.id === 's:100:rules')!;
    assert.deepEqual(s.pinnedVersions, [3, 4]);
    assert.deepEqual(s.activePinnedVersions, [4]);
    assert.equal(sourceChanged(s), false, 'v3 is history; the open assumption is on the latest version');
    assert.deepEqual(historicalVersions(s), [3]);
    assert.match(sourceVersionLine(s), /earlier v3 superseded/);
  });

  test('an open assumption pinned to an older version is still a risk', async () => {
    const store = await seedSupersession(await buildWorld());
    const g = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-1' }) as GraphView;
    const s = sources(g).find((x) => x.id === 's:101:rules')!;
    assert.deepEqual([s.activePinnedVersions, s.latestObservedVersion], [[3], 4]);
    assert.equal(sourceChanged(s), true);
  });
});

// ---- M14.1a: a detected change, not a version number, marks a source; and a section is page + key + occurrence ----------
const PAGE_V3 = '<h1>Rules</h1><p>Window is 30 days. public text</p>';
const user = { kind: 'user', accountId: 'acc-seed' } as const;

/** Pins one assumption with an explicit anchor, so a test can choose the body, key and occurrence. */
async function pinAt(store: MemoryContractStore, issueId: string, id: string, page: string, body: string, key: string, occurrence: number) {
  const snap = (await store.get(issueId)) ?? emptySnapshot(issueId, NOW);
  const r = addAssumption(snap, { id, text: `Statement ${id}`, expectedRev: snap.contract.rev, actor: user,
    source: { kind: 'confluence-page', pageId: page, pageVersion: 3, anchor: capture(body, key, occurrence) } }, NOW);
  if (!r.ok) throw new Error(r.error);
  assert.equal(await store.commit(r.value), 'committed');
}

describe('a source is changed only when a change was detected', () => {
  test('regression: an edit elsewhere on the page advances the observed version but does not mark the section changed', async () => {
    const store = new MemoryContractStore();
    await pinAt(store, '10020', 'a-1', '100', PAGE_V3, 'rules', 1);
    const snap = (await store.get('10020'))!;
    const edited = applyObservation(snap, { kind: 'page', pageId: '100', version: 4, status: 'current', body: `<h1>Intro</h1><p>Unrelated edit.</p>${PAGE_V3}` }, NOW);
    assert.ok(edited);
    assert.equal(await store.commit(edited), 'committed');
    const g = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-20' }) as GraphView;
    assert.ok(g.ok);
    const s = sources(g).find((x) => x.pageId === '100')!;
    assert.equal(s.latestObservedVersion, 4);
    assert.deepEqual(s.activePinnedVersions, [3]);
    assert.equal(sourceChanged(s), false, 'the section text is unchanged, so nothing needs review');
  });

  test('a section whose text changed is marked, because the lifecycle detected it', async () => {
    const store = new MemoryContractStore();
    await pinAt(store, '10020', 'a-1', '100', PAGE_V3, 'rules', 1);
    const snap = (await store.get('10020'))!;
    const changed = applyObservation(snap, { kind: 'page', pageId: '100', version: 4, status: 'current', body: PAGE_V3.replace('30', '14') }, NOW);
    assert.ok(changed);
    assert.equal(await store.commit(changed), 'committed');
    const g = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-20' }) as GraphView;
    assert.ok(g.ok);
    assert.equal(sourceChanged(sources(g).find((x) => x.pageId === '100')!), true);
  });
});

describe('sections with the same heading are separate sources', () => {
  const TWO = '<h1>Rules</h1><p>First rules.</p><h1>Rules</h1><p>Second rules.</p>';

  test('regression: occurrence 1 and occurrence 2 of one heading are two source nodes', async () => {
    const store = new MemoryContractStore();
    await pinAt(store, '10020', 'a-1', '100', TWO, 'rules', 1);
    await pinAt(store, '10020', 'a-2', '100', TWO, 'rules', 2);
    const g = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-20' }) as GraphView;
    assert.ok(g.ok);
    const s = sources(g);
    assert.equal(s.length, 2);
    assert.deepEqual(s.map((x) => x.occurrence).sort(), [1, 2]);
    assert.equal(new Set(s.map((x) => x.id)).size, 2);
    assert.equal(s.find((x) => x.occurrence === 1)!.id, 's:100:rules', 'the first occurrence keeps the id it always had');
  });

  test('regression: a heading that literally ends in #2 cannot collide with occurrence 2 of the shorter heading', async () => {
    const store = new MemoryContractStore();
    const body = `${TWO}<h1>Rules#2</h1><p>Literal.</p>`;
    await pinAt(store, '10020', 'a-1', '100', body, 'rules#2', 1);
    await pinAt(store, '10020', 'a-2', '100', body, 'rules', 2);
    await pinAt(store, '10020', 'a-3', '100', body, 'rules', 1);
    const g = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-20' }) as GraphView;
    assert.ok(g.ok);
    const s = sources(g);
    assert.equal(s.length, 3, 'three different sections are three nodes');
    assert.equal(new Set(s.map((x) => x.id)).size, 3);
  });

  test('regression: another issue pinned to occurrence 2 is not reported as sharing occurrence 1', async () => {
    const store = new MemoryContractStore();
    await pinAt(store, '10020', 'a-1', '100', TWO, 'rules', 1);
    await pinAt(store, '10002', 'a-1', '100', TWO, 'rules', 2);
    const g = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-20' }) as GraphView;
    assert.ok(g.ok);
    assert.equal(g.edges.filter((e) => e.kind === 'affects').length, 0, 'PAY-2 depends on a different section of the same page');
    const h = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-2' }) as GraphView;
    assert.ok(h.ok && sources(h).every((x) => x.occurrence === 2));
  });
});
