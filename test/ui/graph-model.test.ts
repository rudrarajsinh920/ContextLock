import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { getGraph, type GraphView } from '../../src/contract/graph.ts';
import { jiraHref, confluenceHref, layout, listModel, SIZE, statusCounts, statusKey, STATUS_MARK, versionLine, visible, type StatusKey } from '../../src/ui/graph-model.ts';
import { buildWorld, depsFor, EDITOR, READER, seedSupersession } from '../fixtures/dashboard-world.ts';
import type { ContractStore } from '../../src/contract/store.ts';

let store: ContractStore;
before(async () => { store = await seedSupersession(await buildWorld()); });
const view = async (p = EDITOR, key = 'PAY-1') => (await getGraph(depsFor(store, p), { issueKey: key })) as GraphView;
const overlap = (a: { x: number; y: number; w: number; h: number }, b: typeof a) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('layout', () => {
  test('is deterministic and never overlaps two nodes', async () => {
    const g = await view();
    const a = layout(visible(g, new Set())); const b = layout(visible(g, new Set()));
    assert.deepEqual([...a], [...b]);
    const boxes = [...a.values()];
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(!overlap(boxes[i]!, boxes[j]!), `${i} overlaps ${j}`);
    assert.equal(a.size, g.nodes.length);
  });

  test('columns run issue, assumption, source, affected issue from left to right', async () => {
    const g = await view();
    const l = layout(visible(g, new Set()));
    const x = (id: string) => l.get(id)!.x;
    assert.ok(x('i:10001') < x('a:10001:a-1') && x('a:10001:a-1') < x('s:100:rules') && x('s:100:rules') < x('i:10002'));
  });

  test('every node gets the size of its kind', async () => {
    const g = await view();
    for (const n of g.nodes) assert.equal(layout(visible(g, new Set())).get(n.id)!.w, SIZE[n.kind].w);
  });
});

describe('status filter', () => {
  test('hiding a status removes those assumptions and only what depended on them', async () => {
    const g = await view();
    const all = visible(g, new Set());
    assert.equal(all.nodes.length, g.nodes.length);
    const v = visible(g, new Set<StatusKey>(['needs-revalidation']));
    assert.ok(!v.nodes.some((n) => n.id === 'a:10001:a-2'));
    assert.ok(!v.nodes.some((n) => n.id === 's:101:rules'), 'the source that only that assumption used is gone');
    assert.ok(v.nodes.some((n) => n.id === 's:100:rules'));
    for (const e of v.edges) assert.ok(v.nodes.some((n) => n.id === e.from) && v.nodes.some((n) => n.id === e.to));
    assert.ok(v.nodes.some((n) => n.id === 'i:10001'), 'the focus issue stays');
  });

  test('hiding everything leaves the focus issue alone', async () => {
    const g = await view();
    const v = visible(g, new Set(Object.keys(STATUS_MARK) as StatusKey[]));
    assert.deepEqual(v.nodes.map((n) => n.id), ['i:10001']);
  });

  test('counts come from the nodes', async () => {
    const c = statusCounts(await view());
    assert.equal(c['needs-revalidation'], 1);
    assert.equal(c.current + c.resolved + c.invalidated + c.unverifiable + c['source-deleted'] + c['needs-revalidation'], 2);
  });

  test('a resolved assumption has its own status although it stays invalidated', async () => {
    const g = await view(EDITOR, 'PAY-20');
    const old = g.nodes.find((n) => n.id === 'a:10020:a-1')!;
    assert.equal(old.kind === 'assumption' && statusKey(old), 'resolved');
  });
});

describe('list view and wording', () => {
  test('lists every assumption and the other issues, as text', async () => {
    const groups = listModel(visible(await view(), new Set()));
    assert.deepEqual(groups.map((g) => g.id), ['assumptions', 'affected']);
    assert.equal(groups[0]!.rows.length, 2);
    assert.match(groups[0]!.rows[0]!.detail, /Needs review/);
    assert.equal(groups[1]!.rows.length, 5);
  });

  test('a restricted source reads as restricted and names nothing', async () => {
    const g = await view(READER, 'PAY-3');
    const text = JSON.stringify(listModel(visible(g, new Set())));
    assert.match(text, /Restricted source/);
    assert.ok(!text.includes('103') && !/SECRET-/.test(text));
  });

  test('supersession is stated in the list', async () => {
    const g = await view(EDITOR, 'PAY-20');
    assert.match(JSON.stringify(listModel(visible(g, new Set()))), /superseded by/);
  });

  test('version line shows both numbers only when they differ', () => {
    assert.equal(versionLine({ pinnedVersion: 3, observedVersion: 4 }), 'v3 pinned · v4 latest');
    assert.equal(versionLine({ pinnedVersion: 3, observedVersion: 3 }), 'v3 pinned');
    assert.equal(versionLine({}), null);
  });

  test('links are built from validated ids only', () => {
    assert.equal(jiraHref('PAY-1'), '/browse/PAY-1');
    assert.equal(jiraHref('PAY-1/../x'), null);
    assert.equal(confluenceHref('123'), '/wiki/pages/viewpage.action?pageId=123');
    assert.equal(confluenceHref('1;alert(1)'), null);
  });
});
