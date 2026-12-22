// M14.1d: the Blast Radius screen model. Pure and tested; the Frame renders what this returns and decides nothing itself.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { parseBlastRequest, type BlastAssumption, type BlastEvidence, type BlastRadiusView } from '../../src/contract/blast.ts';
import type { GraphNode, SourceNode } from '../../src/contract/graph.ts';
import { layout, visible } from '../../src/ui/graph-model.ts';
import {
  activeBreakdown, BLAST_DISCLOSURE, BLAST_EMPTY, blastError, blastGraph, blastIssues, blastKey, blastMetrics, blastNotices, blastPhase, blastReducer,
  blastRequestOf, evidenceEntries, IDLE, sourceFacts, type BlastReply,
} from '../../src/ui/blast-model.ts';

// ---- fixtures -------------------------------------------------------------------------------------------------------
const DIFF = { identical: false, truncated: false, ops: [{ op: 'equal' as const, text: 'Refunds close after ' }, { op: 'delete' as const, text: '30' }, { op: 'insert' as const, text: '15' }, { op: 'equal' as const, text: ' days.' }] };
const A = (o: Partial<BlastAssumption> & { id: string }): BlastAssumption => ({
  text: `Text of ${o.id}`, dependency: 'active', status: 'current', requiresReview: false, pinnedVersion: 1, observedVersion: 3, evidence: 'e1', ...o,
});
const issue = (key: string, assumptions: BlastAssumption[], extra: Partial<BlastRadiusView['issues'][number]> = {}) => ({ key, summary: `Summary ${key}`, project: key.split('-')[0]!, jiraStatus: 'In Progress', assumptions, ...extra });
const count = (assumptions: number, issues: number) => ({ assumptions, issues });

const REVIEW = A({ id: 'a-1', status: 'needs-revalidation', requiresReview: true, evidence: 'e1' });
const RETIRED = A({ id: 'a-1', dependency: 'historical', status: 'invalidated', evidence: 'e2', resolution: { kind: 'retired', at: '2026-12-15T09:00:00.000Z' } });
const CHANGE: BlastEvidence = { id: 'e1', change: { reason: 'section-changed', observedVersion: 3, suggestion: false, diff: DIFF } };
const PINNED: BlastEvidence = { id: 'e2', excerpt: 'Refund eligibility is 30 days.' };

const MIXED: BlastRadiusView = {
  ok: true, generatedAt: '2026-12-16T10:00:00.000Z', coverage: { kind: 'bounded-preview', pageIndexRows: 300, issues: 25, searchCalls: 40 },
  source: { pageId: '8028161', scope: 'section', sectionKey: 'rules', occurrence: 1, pageTitle: 'M14 — Section Dependency Test', latestObservedVersion: 3, checkedAt: '2026-12-16T09:30:00.000Z' },
  counts: { total: count(2, 2), active: count(1, 1), requiresReview: count(1, 1), historical: count(1, 1) },
  issues: [issue('CTX-5', [RETIRED]), issue('CTX-4', [REVIEW])], evidence: [CHANGE, PINNED], truncated: false, incomplete: false,
};
const EMPTY: BlastRadiusView = { ...MIXED, source: { pageId: '8028161', scope: 'section', sectionKey: 'rules', occurrence: 1 }, counts: { total: count(0, 0), active: count(0, 0), requiresReview: count(0, 0), historical: count(0, 0) }, issues: [], evidence: [] };
const src = (o: Partial<SourceNode> = {}): SourceNode => ({ id: 's:8028161:rules', kind: 'source', pageId: '8028161', sectionKey: 'rules', occurrence: 1, pinnedVersions: [1], activePinnedVersions: [1], changeDetected: true, latestObservedVersion: 3, ...o });

// ---- request identity -----------------------------------------------------------------------------------------------
describe('request identity', () => {
  test('comes from the source node, never from its title', () => {
    assert.deepEqual(blastRequestOf(src()), { pageId: '8028161', scope: 'section', sectionKey: 'rules', occurrence: 1 });
    const second = blastRequestOf(src({ id: 's#2:8028161:rules', occurrence: 2, pageTitle: 'Same title' }));
    const first = blastRequestOf(src({ pageTitle: 'Same title' }));
    assert.equal(second!.occurrence, 2);
    assert.notEqual(blastKey(first!), blastKey(second!), 'duplicate headings are two sources');
  });

  test('a whole page is scope page with occurrence 1, a heading is scope section', () => {
    assert.deepEqual(blastRequestOf(src({ sectionKey: '' })), { pageId: '8028161', scope: 'page', sectionKey: '', occurrence: 1 });
    assert.equal(blastRequestOf(src({ sectionKey: 'Rules > Refunds', occurrence: 3 }))!.scope, 'section');
    assert.notEqual(blastKey(blastRequestOf(src({ sectionKey: '' }))!), blastKey(blastRequestOf(src({ sectionKey: 'rules' }))!));
  });

  test('only a readable source node gets a request: restricted, issue and assumption nodes never do', () => {
    const others: GraphNode[] = [
      { id: 'h:1:a', kind: 'hidden' },
      { id: 'i:1', kind: 'issue', key: 'CTX-4', summary: 's', project: 'CTX', jiraStatus: 'To Do', focus: true },
      { id: 'a:1:a-1', kind: 'assumption', issueKey: 'CTX-4', text: 't', status: 'current', history: [] },
    ];
    for (const n of others) assert.equal(blastRequestOf(n), null, n.kind);
  });

  test('agrees with the resolver on every input, so a request the UI builds is never rejected', () => {
    const pages = ['8028161', '', 'abc', '1'.repeat(21)];
    const keys = ['', 'rules', 'x'.repeat(2001)];
    const occs = [0, 1, 2, 1001, 1.5];
    for (const pageId of pages) for (const sectionKey of keys) for (const occurrence of occs) {
      const ui = blastRequestOf(src({ pageId, sectionKey, occurrence }));
      const scope = sectionKey === '' ? 'page' : 'section';
      const server = parseBlastRequest({ pageId, scope, sectionKey, occurrence });
      assert.deepEqual(ui, server, `${pageId}|${sectionKey.length}|${occurrence}`);
    }
  });
});

// ---- summary --------------------------------------------------------------------------------------------------------
describe('impact summary', () => {
  test('four labelled counts, each straight from the reply and none a sum of the others', () => {
    const m = blastMetrics(MIXED);
    assert.deepEqual(m.map((x) => [x.id, x.value]), [['active-issues', 1], ['review-issues', 1], ['review-assumptions', 1], ['historical', 1]]);
    for (const x of m) assert.match(x.label, /^Listed /);
    assert.equal(new Set(m.map((x) => x.label)).size, 4);
  });

  test('one issue in two buckets is shown in both and never added', () => {
    const both = { ...MIXED, counts: { total: count(3, 1), active: count(2, 1), requiresReview: count(1, 1), historical: count(1, 1) }, issues: [issue('CTX-4', [REVIEW, A({ id: 'a-2' }), { ...RETIRED, id: 'a-3' }])] };
    const m = blastMetrics(both);
    assert.deepEqual(m.map((x) => x.value), [1, 1, 1, 1]);
    assert.ok(!m.some((x) => /total/i.test(x.label)));
  });

  test('a historical dependency never raises an active or review count', () => {
    const only = { ...MIXED, counts: { total: count(1, 1), active: count(0, 0), requiresReview: count(0, 0), historical: count(1, 1) }, issues: [issue('CTX-5', [RETIRED])] };
    assert.deepEqual(blastMetrics(only).map((x) => x.value), [0, 0, 0, 1]);
    assert.deepEqual(activeBreakdown(only), []);
  });

  test('invalidated, unverifiable and source-deleted stay apart from needs review', () => {
    const v = { ...MIXED, issues: [issue('CTX-4', [REVIEW, A({ id: 'a-2', status: 'invalidated' }), A({ id: 'a-3', status: 'unverifiable', unverifiableReason: 'no-access' }), A({ id: 'a-4', status: 'source-deleted' }), A({ id: 'a-5' })])] };
    const b = Object.fromEntries(activeBreakdown(v).map((x) => [x.key, x.count]));
    assert.deepEqual(b, { 'needs-revalidation': 1, 'source-deleted': 1, unverifiable: 1, invalidated: 1, current: 1 });
    assert.equal(blastIssues(v)[0]!.active.find((x) => x.assumptionId === 'a-2')!.requiresReview, false);
  });

  test('the phase tells "nothing listed", "dependencies but none to review", "review" and "history only" apart', () => {
    assert.equal(blastPhase(EMPTY), 'empty');
    const quiet = { ...MIXED, counts: { total: count(1, 1), active: count(1, 1), requiresReview: count(0, 0), historical: count(0, 0) }, issues: [issue('CTX-4', [A({ id: 'a-1' })])] };
    assert.equal(blastPhase(quiet), 'no-review');
    assert.equal(blastPhase(MIXED), 'review');
    assert.equal(blastPhase({ ...MIXED, counts: { total: count(1, 1), active: count(0, 0), requiresReview: count(0, 0), historical: count(1, 1) }, issues: [issue('CTX-5', [RETIRED])] }), 'historical-only');
  });
});

// ---- bounded-preview wording ----------------------------------------------------------------------------------------
describe('bounded-preview wording', () => {
  test('the two fixed sentences are exact', () => {
    assert.equal(BLAST_DISCLOSURE, 'Preview: some issues you can see may not be listed.');
    assert.equal(BLAST_EMPTY, 'No dependants found in this preview.');
  });

  test('no screen file claims completeness or safety', () => {
    const banned = [/all affected issues/i, /complete impact analysis/i, /no issues are affected/i, /safe to proceed/i, /100% impact coverage/i, /\bnothing is affected\b/i];
    for (const f of ['src/ui/blast-model.ts', 'static/graph/src/Blast.tsx', 'static/graph/src/demo.ts']) {
      const text = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
      for (const re of banned) assert.doesNotMatch(text, re, `${f} says ${re}`);
    }
  });

  test('truncated and incomplete are explained without revealing anything hidden, and incomplete offers a retry', () => {
    assert.deepEqual(blastNotices(MIXED), []);
    const t = blastNotices({ ...MIXED, truncated: true });
    assert.equal(t.length, 1);
    assert.match(t[0]!.text, /may have been omitted/);
    assert.equal(t[0]!.retry, false);
    const i = blastNotices({ ...MIXED, incomplete: true });
    assert.match(i[0]!.text, /could not be read/);
    assert.equal(i[0]!.retry, true);
    for (const n of [...t, ...i]) assert.doesNotMatch(n.text, /\d/, 'no number can leak a hidden record');
  });

  test('omitted evidence is announced once and points to the issue', () => {
    const v = { ...MIXED, evidence: [{ id: 'e1', omitted: true as const }, PINNED] };
    const n = blastNotices(v);
    assert.deepEqual(n.map((x) => x.id), ['omitted']);
    assert.match(n[0]!.text, /issue/i);
  });
});

// ---- affected issue list --------------------------------------------------------------------------------------------
describe('affected issue list', () => {
  test('issues needing review come first, historical-only last, and each keeps its own assumptions', () => {
    const v = { ...MIXED, issues: [issue('CTX-5', [RETIRED]), issue('CTX-9', [A({ id: 'a-1' })]), issue('CTX-4', [REVIEW])] };
    assert.deepEqual(blastIssues(v).map((r) => r.key), ['CTX-4', 'CTX-9', 'CTX-5']);
  });

  test('active and historical dependencies are separate groups inside an issue', () => {
    const v = { ...MIXED, issues: [issue('CTX-4', [REVIEW, { ...RETIRED, id: 'a-2' }])] };
    const [row] = blastIssues(v);
    assert.deepEqual(row!.active.map((x) => x.assumptionId), ['a-1']);
    assert.deepEqual(row!.historical.map((x) => x.assumptionId), ['a-2']);
    assert.equal(row!.historical[0]!.label, 'Retired');
  });

  test('a row carries key, summary, Jira status, context status, evidence availability and a safe Jira path', () => {
    const [ctx5, ctx4] = [blastIssues(MIXED)[1]!, blastIssues(MIXED)[0]!];
    assert.equal(ctx4.key, 'CTX-4');
    assert.equal(ctx4.summary, 'Summary CTX-4');
    assert.equal(ctx4.jiraStatus, 'In Progress');
    assert.equal(ctx4.context, 'needs-revalidation');
    assert.equal(ctx4.evidence, 'change');
    assert.equal(ctx4.href, '/browse/CTX-4');
    assert.equal(ctx5.context, 'resolved', 'only closed assumptions on this section');
    assert.equal(ctx5.evidence, 'excerpt');
  });

  test('a key that is not a Jira key gets no link', () => {
    const v = { ...MIXED, issues: [issue('not a key', [A({ id: 'a-1' })])] };
    assert.equal(blastIssues(v)[0]!.href, null);
  });

  test('evidence availability says omitted when any assumption of the issue lost its evidence', () => {
    const v = { ...MIXED, evidence: [{ id: 'e1', omitted: true as const }, PINNED] };
    assert.equal(blastIssues(v).find((r) => r.key === 'CTX-4')!.evidence, 'omitted');
  });

  test('every assumption of every listed issue is present exactly once', () => {
    const v = { ...MIXED, issues: [issue('CTX-4', [REVIEW, A({ id: 'a-2' })]), issue('CTX-5', [RETIRED])] };
    const rows = blastIssues(v).flatMap((r) => [...r.active, ...r.historical]).map((x) => x.id);
    assert.equal(new Set(rows).size, 3);
    assert.equal(rows.length, 3);
  });
});

// ---- evidence -------------------------------------------------------------------------------------------------------
describe('change evidence', () => {
  test('source facts name the page, the section, the pinned and the latest observed version, and the check time', () => {
    const f = sourceFacts(MIXED);
    assert.equal(f.page, 'M14 — Section Dependency Test');
    assert.equal(f.section, 'rules');
    assert.equal(f.occurrence, 1);
    assert.equal(f.pinned, 'v1');
    assert.equal(f.latestObserved, 'v3');
    assert.match(f.latestNote, /not necessarily the live Confluence version/);
    assert.ok(f.checkedAt && f.checkedAt.length > 4);
  });

  test('a page without a title falls back to its id; a whole page is named as such', () => {
    const f = sourceFacts({ ...MIXED, source: { pageId: '8028161', scope: 'page', sectionKey: '', occurrence: 1 } });
    assert.equal(f.page, 'Page 8028161');
    assert.equal(f.section, 'Whole page');
    assert.equal(f.latestObserved, null);
    assert.equal(f.checkedAt, null);
  });

  test('different baselines are separate entries; identical ones were already merged by the resolver', () => {
    const e = evidenceEntries(MIXED);
    assert.deepEqual(e.map((x) => [x.id, x.kind]), [['e1', 'change'], ['e2', 'excerpt']]);
    assert.equal(e[0]!.diff, DIFF);
    assert.equal(e[0]!.reasonText, 'The section text changed.');
    assert.equal(e[0]!.observedVersion, 3);
    assert.deepEqual(e[0]!.users.map((u) => [u.issueKey, u.assumptionId, u.pinned]), [['CTX-4', 'a-1', 1]]);
    assert.equal(e[1]!.excerpt, 'Refund eligibility is 30 days.');
    assert.equal(e[1]!.users[0]!.historical, true);
  });

  test('omitted evidence is shown as omitted and nothing is made up', () => {
    const e = evidenceEntries({ ...MIXED, evidence: [{ id: 'e1', omitted: true }, { id: 'e2' }] });
    assert.deepEqual(e.map((x) => x.kind), ['omitted', 'none']);
    assert.equal(e[0]!.diff, undefined);
    assert.equal(e[0]!.excerpt, undefined);
  });

  test('a suggestion is flagged so a person confirms it', () => {
    const e = evidenceEntries({ ...MIXED, evidence: [{ id: 'e1', change: { reason: 'section-relocated', observedVersion: 3, suggestion: true } }, PINNED] });
    assert.equal(e[0]!.suggestion, true);
    assert.equal(e[0]!.diff, undefined);
  });
});

// ---- graph ----------------------------------------------------------------------------------------------------------
describe('graph from the reply', () => {
  const g = blastGraph(MIXED, 's:8028161:rules');

  test('has one issue node per listed issue, one assumption node per listed assumption and the selected source', () => {
    assert.equal(g.nodes.filter((n) => n.kind === 'issue').length, MIXED.issues.length);
    assert.equal(g.nodes.filter((n) => n.kind === 'assumption').length, 2);
    assert.deepEqual(g.nodes.filter((n) => n.kind === 'source').map((n) => n.id), ['s:8028161:rules']);
    assert.equal(g.nodes.length, 5);
  });

  test('draws only has and depends edges: no transitive dependency is implied', () => {
    assert.deepEqual([...new Set(g.edges.map((e) => e.kind))].sort(), ['depends', 'has']);
    assert.equal(g.edges.filter((e) => e.kind === 'depends').length, 2);
    for (const e of g.edges.filter((x) => x.kind === 'depends')) assert.equal(e.to, 's:8028161:rules');
  });

  test('a historical dependency is marked, an active one is not', () => {
    const dep = g.edges.filter((e) => e.kind === 'depends');
    const hist = dep.filter((e) => g.historicalEdges.has(e.id));
    assert.equal(hist.length, 1);
    assert.match(hist[0]!.from, /^a:CTX-5:a-1$/);
  });

  test('node statuses are the reply statuses and a retired one keeps its resolution', () => {
    const a = (id: string) => g.nodes.find((n) => n.id === id)! as Extract<GraphNode, { kind: 'assumption' }>;
    assert.equal(a('a:CTX-4:a-1').status, 'needs-revalidation');
    assert.equal(a('a:CTX-5:a-1').resolution?.kind, 'retired');
    assert.ok(a('a:CTX-4:a-1').pending?.diff);
  });

  test('the source node carries only what the reply says about it', () => {
    const s = g.nodes.find((n) => n.kind === 'source') as SourceNode;
    assert.equal(s.pageTitle, 'M14 — Section Dependency Test');
    assert.equal(s.latestObservedVersion, 3);
    assert.deepEqual(s.activePinnedVersions, [1]);
    assert.equal(s.changeDetected, true);
  });

  test('the existing layout takes it: issues, then assumptions, then the source, none overlapping', () => {
    const l = layout(visible(g, new Set()));
    assert.equal(l.size, g.nodes.length);
    assert.ok(l.get('i:CTX-4')!.x < l.get('a:CTX-4:a-1')!.x && l.get('a:CTX-4:a-1')!.x < l.get('s:8028161:rules')!.x);
  });

  test('an empty reply has no graph, so no node can outnumber the list', () => {
    const e = blastGraph(EMPTY, 's:8028161:rules');
    assert.deepEqual([e.nodes.length, e.edges.length], [0, 0]);
  });
});

// ---- errors ---------------------------------------------------------------------------------------------------------
describe('errors', () => {
  test('every resolver error has plain words, and only a transient one invites a retry', () => {
    for (const code of ['not-found', 'forbidden', 'transient', 'bad-request', 'internal-error', 'something-new']) {
      const e = blastError(code);
      assert.ok(e.title.length > 3 && e.text.length > 10, code);
      assert.equal(e.retry, code === 'transient' || code === 'internal-error' || code === 'something-new', code);
    }
  });

  test('an access refusal does not say whether the section exists', () => {
    const e = blastError('not-found');
    assert.match(e.text, /does not exist, or you cannot access/i);
    assert.doesNotMatch(blastError('forbidden').text, /exist/i);
  });
});

// ---- request lifecycle ----------------------------------------------------------------------------------------------
describe('request lifecycle', () => {
  const r1 = blastRequestOf(src())!;
  const r2 = blastRequestOf(src({ occurrence: 2 }))!;
  const ok = (view: BlastRadiusView): BlastReply => ({ ok: true, value: view });

  test('start then result shows the reply', () => {
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: r1 });
    assert.equal(s.phase, 'loading');
    s = blastReducer(s, { type: 'result', ticket: 1, reply: ok(MIXED) });
    assert.equal(s.phase, 'ready');
    assert.equal(s.phase === 'ready' && s.view, MIXED);
  });

  test('a slow answer for an earlier source never replaces the newer selection', () => {
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: r1 });
    s = blastReducer(s, { type: 'start', ticket: 2, request: r2 });
    s = blastReducer(s, { type: 'result', ticket: 1, reply: ok(MIXED) });
    assert.equal(s.phase, 'loading');
    assert.equal(s.phase === 'loading' && s.request.occurrence, 2);
  });

  test('a late answer after closing the preview is dropped', () => {
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: r1 });
    s = blastReducer(s, { type: 'close' });
    s = blastReducer(s, { type: 'result', ticket: 1, reply: ok(MIXED) });
    assert.equal(s.phase, 'idle');
  });

  test('starting another source clears the previous evidence at once', () => {
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: r1 });
    s = blastReducer(s, { type: 'result', ticket: 1, reply: ok(MIXED) });
    s = blastReducer(s, { type: 'start', ticket: 2, request: r2 });
    assert.equal(s.phase, 'loading');
    assert.ok(!('view' in s));
  });

  test('an authorization failure drops the preview and keeps nothing of it', () => {
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: r1 });
    s = blastReducer(s, { type: 'result', ticket: 1, reply: ok(MIXED) });
    s = blastReducer(s, { type: 'start', ticket: 2, request: r1 });
    s = blastReducer(s, { type: 'result', ticket: 2, reply: { ok: false, error: 'not-found' } });
    assert.equal(s.phase, 'error');
    assert.ok(!('view' in s));
    assert.equal(s.phase === 'error' && s.error, 'not-found');
  });

  test('a reply that is about another source is refused, not shown', () => {
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: r1 });
    s = blastReducer(s, { type: 'result', ticket: 1, reply: ok({ ...MIXED, source: { ...MIXED.source, occurrence: 2 } }) });
    assert.equal(s.phase, 'error');
    assert.ok(!('view' in s));
  });

  test('a reply for a whole page and one for a section of the same page are different sources', () => {
    const whole = blastRequestOf(src({ sectionKey: '' }))!;
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: whole });
    s = blastReducer(s, { type: 'result', ticket: 1, reply: ok(MIXED) });
    assert.equal(s.phase, 'error');
  });

  test('retry is a new start for the same request', () => {
    let s = blastReducer(IDLE, { type: 'start', ticket: 1, request: r1 });
    s = blastReducer(s, { type: 'result', ticket: 1, reply: { ok: false, error: 'transient' } });
    s = blastReducer(s, { type: 'start', ticket: 2, request: r1 });
    s = blastReducer(s, { type: 'result', ticket: 2, reply: ok(MIXED) });
    assert.equal(s.phase, 'ready');
  });
});
