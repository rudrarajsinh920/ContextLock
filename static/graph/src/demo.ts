// Synthetic data for LOCAL browser tests only (`vite build --mode demo` -> build-demo/). The production build never includes
// this file: api.ts reaches it only behind `import.meta.env.MODE === 'demo'`, which Vite resolves at build time.
import type { AssumptionNode, GraphEdge, GraphNode, GraphView, GraphFocus } from '../../../src/contract/graph';
import type { BlastRequest } from '../../../src/contract/blast';
import type { BlastReply } from '../../../src/ui/blast-model';
import type { IssueChoice } from './api';

const STATUSES = ['current', 'needs-revalidation', 'current', 'unverifiable', 'invalidated', 'current', 'source-deleted'] as const;
const nodesParam = () => Math.min(100, Math.max(5, Number(new URLSearchParams(location.search).get('nodes') ?? 25) || 25));

export function demoChoices(): IssueChoice[] {
  return [{ key: 'DEMO-1', summary: 'Synthetic focus issue', contract: 'needs-revalidation' }, { key: 'DEMO-2', summary: 'Another synthetic issue', contract: 'current' }];
}

export function demoGraph(focus: GraphFocus): { ok: true; value: Omit<GraphView, 'ok'> } {
  if (new URLSearchParams(location.search).get('scenario') === 'm14') return m14Graph(focus);
  const total = nodesParam();
  const A = Math.max(2, Math.round(total * 0.3)); const S = Math.max(1, Math.round(total * 0.25)); const H = Math.max(1, Math.round(total * 0.08));
  const I = Math.max(0, total - 1 - A - S - H);
  const nodes: GraphNode[] = []; const edges: GraphEdge[] = [];
  const key = 'issueKey' in focus ? focus.issueKey : 'DEMO-1';
  nodes.push({ id: 'i:1', kind: 'issue', key, summary: 'Synthetic focus issue for local testing', project: 'DEMO', jiraStatus: 'In Progress', focus: true, contract: 'needs-revalidation' });
  for (let s = 0; s < S; s++) {
    nodes.push({ id: `s:${100 + s}:section-${s}`, kind: 'source', pageId: String(100 + s), sectionKey: `Section ${s + 1} > rules`, excerpt: 'Refunds close after 30 days.', occurrence: 1, changeDetected: s % 3 === 1, pinnedVersions: [3], activePinnedVersions: [3], pageTitle: ['Refund policy', 'Settlement rules', 'Payments handbook'][s % 3], latestObservedVersion: 3 + (s % 3 === 1 ? 1 : 0), checkedAt: '2026-12-13T09:00:00.000Z' });
  }
  for (let h = 0; h < H; h++) nodes.push({ id: `h:1:h${h}`, kind: 'hidden' });
  for (let a = 0; a < A; a++) {
    const st = STATUSES[a % STATUSES.length]!;
    const hidden = a < H;
    const srcIdx = a % S;
    const n: AssumptionNode = {
      id: `a:1:a-${a}`, kind: 'assumption', issueKey: key, text: `Synthetic assumption ${a + 1}: the rule described in section ${srcIdx + 1} still holds.`, status: hidden ? 'unverifiable' : st,
      ...(hidden ? { unverifiableReason: 'no-access' as const } : { pinnedVersion: 3, observedVersion: 3 + (st === 'needs-revalidation' ? 1 : 0), checkedAt: '2026-12-13T09:00:00.000Z' }),
      ...(!hidden && st === 'needs-revalidation' ? { pending: { reason: 'section-changed' as const, observedVersion: 4, suggestion: false, diff: { identical: false, truncated: false, ops: [{ op: 'equal' as const, text: 'Refunds close after ' }, { op: 'delete' as const, text: '30' }, { op: 'insert' as const, text: '14' }, { op: 'equal' as const, text: ' days.' }] } } } : {}),
      history: [{ id: `e${a}`, at: '2026-12-12T09:00:00.000Z', action: 'assumption-added', actor: 'demo-user' }],
    };
    nodes.push(n);
    edges.push({ id: `has:${n.id}`, kind: 'has', from: 'i:1', to: n.id });
    edges.push({ id: `dep:${n.id}`, kind: 'depends', from: n.id, to: hidden ? `h:1:h${a}` : `s:${100 + srcIdx}:section-${srcIdx}` });
  }
  if (A > 3) {
    const old = nodes.find((x) => x.id === 'a:1:a-2') as AssumptionNode;
    old.status = 'invalidated'; old.resolution = { kind: 'superseded', supersededBy: 'a-3', at: '2026-12-13T08:00:00.000Z' };
    edges.push({ id: 'sup:a:1:a-2', kind: 'supersedes', from: 'a:1:a-2', to: 'a:1:a-3' });
  }
  for (let i = 0; i < I; i++) {
    const src = nodes.filter((x) => x.kind === 'source')[i % S]!;
    nodes.push({ id: `i:${10 + i}`, kind: 'issue', key: `DEMO-${10 + i}`, summary: `Synthetic related issue ${i + 1}`, project: 'DEMO', jiraStatus: 'To Do', focus: false });
    edges.push({ id: `aff:${src.id}:i:${10 + i}`, kind: 'affects', from: src.id, to: `i:${10 + i}`, count: 1, status: 'current' });
  }
  return { ok: true, value: { generatedAt: '2026-12-13T10:00:00.000Z', focus: { kind: 'issue', key }, nodes, edges, truncated: false, incomplete: false } };
}

// ---- Home and Dashboard demo data (same rule: demo builds only) ----------------------------------------------------------
import type { DashboardView, DecisionRow, HomeView, IssueRow } from '../../../src/contract/dashboard';

const ISSUES: IssueRow[] = [
  { issueId: '1', key: 'PAY-12', summary: 'Retry failed card payments up to three times', project: 'PAY', jiraStatus: 'In Progress', contract: 'invalidated', active: 3, needsReview: 0, attention: 2, freshness: 'fresh', oldestCheck: '2026-12-14T08:40:00.000Z' },
  { issueId: '2', key: 'PAY-9', summary: 'Refund window follows the published policy', project: 'PAY', jiraStatus: 'In Review', contract: 'needs-revalidation', active: 2, needsReview: 1, attention: 1, freshness: 'fresh', oldestCheck: '2026-12-14T09:10:00.000Z' },
  { issueId: '3', key: 'ONB-31', summary: 'Show the data-processing notice before sign-up', project: 'ONB', jiraStatus: 'To Do', contract: 'unverifiable', active: 2, needsReview: 0, attention: 1, freshness: 'unknown' },
  { issueId: '4', key: 'PAY-18', summary: 'Settlement report uses the agreed cut-off time', project: 'PAY', jiraStatus: 'In Progress', contract: 'source-deleted', active: 1, needsReview: 0, attention: 1, freshness: 'stale', oldestCheck: '2026-12-11T10:00:00.000Z' },
  { issueId: '5', key: 'ONB-27', summary: 'Password rules match the security standard', project: 'ONB', jiraStatus: 'Done', contract: 'current', active: 4, needsReview: 0, attention: 0, freshness: 'fresh', oldestCheck: '2026-12-14T07:55:00.000Z' },
  { issueId: '6', key: 'PAY-4', summary: 'Currency rounding follows the finance guideline', project: 'PAY', jiraStatus: 'In Progress', contract: 'current', active: 2, needsReview: 0, attention: 0, freshness: 'fresh', oldestCheck: '2026-12-14T08:05:00.000Z' },
  { issueId: '7', key: 'ONB-8', summary: 'Welcome email copy is approved by legal', project: 'ONB', jiraStatus: 'Done', contract: 'resolved', active: 0, needsReview: 0, attention: 0, freshness: 'fresh' },
];
const DECISIONS: DecisionRow[] = [
  { id: 'd1', at: '2026-12-14T09:40:00.000Z', accountId: 'a', action: 'revalidated', issueKey: 'ONB-27', issueSummary: 'Password rules match the security standard', text: 'Passwords need at least 12 characters.', reason: 'Standard v4 still says 12.' },
  { id: 'd2', at: '2026-12-14T08:12:00.000Z', accountId: 'a', action: 'invalidated', issueKey: 'PAY-12', issueSummary: 'Retry failed card payments up to three times', text: 'A declined card is retried at most three times.', reason: 'The payments policy now allows two retries.' },
  { id: 'd3', at: '2026-12-13T16:30:00.000Z', accountId: 'a', action: 'change-detected', issueKey: 'PAY-9', issueSummary: 'Refund window follows the published policy', text: 'Refunds are accepted within 7 days of purchase.' },
];

// ?health=0|50|100 shows the ring at those values in local browser checks. The demo build only.
export function demoHome(): { ok: true; value: Omit<HomeView, 'ok'> } {
  const h = new URLSearchParams(location.search).get('health');
  if (h === '0' || h === '50' || h === '100') {
    const cur = h === '100' ? 4 : h === '50' ? 2 : 0;
    const rows = ISSUES.slice(0, 4).map((r, i) => (i < cur ? { ...r, contract: 'current' as const, attention: 0 } : { ...r, contract: 'needs-revalidation' as const, attention: 1 }));
    const attention = rows.filter((r) => r.attention > 0);
    return { ok: true, value: { generatedAt: '2026-12-14T10:00:00.000Z', complete: true, incomplete: [], issues: 4, counts: { current: cur, 'needs-revalidation': 4 - cur, invalidated: 0, unverifiable: 0, 'source-deleted': 0, resolved: 0 }, monitored: 4, attention, attentionTotal: attention.length, decisions: h === '100' ? [] : DECISIONS, facets: { projects: ['ONB', 'PAY'], statuses: ['Done', 'In Progress'] } } };
  }
  const attention = ISSUES.filter((r) => r.attention > 0);
  return { ok: true, value: {
    generatedAt: '2026-12-14T10:00:00.000Z', complete: true, incomplete: [], issues: ISSUES.length,
    counts: { current: 2, 'needs-revalidation': 1, invalidated: 1, unverifiable: 1, 'source-deleted': 1, resolved: 1 }, monitored: 6,
    attention, attentionTotal: attention.length, decisions: DECISIONS, facets: { projects: ['ONB', 'PAY'], statuses: ['Done', 'In Progress', 'In Review', 'To Do'] },
  } };
}

export function demoDashboard(p: Record<string, unknown>): { ok: true; value: Omit<DashboardView, 'ok'> } {
  const c = Array.isArray(p['contract']) ? (p['contract'] as string[]) : [];
  const rows = ISSUES.filter((r) => (!c.length || c.includes(r.contract)) && (!p['project'] || r.project === p['project']) && (!p['jiraStatus'] || r.jiraStatus === p['jiraStatus'])
    && (!p['stale'] || r.freshness === 'stale') && (!p['key'] || r.key === p['key']));
  return { ok: true, value: { rows, incomplete: [] } };
}

// ---- Blast Radius demo (the M14 live-test scenario). ?scenario=m14 draws the graph; ?blast=<variant> picks the preview. Demo builds only. ----
const M14_PAGE = '8028161';
const M14_TITLE = 'M14 — Section Dependency Test';
const CHECKED = '2026-12-16T09:30:00.000Z';
const SWAP = { identical: false, truncated: false, ops: [{ op: 'equal' as const, text: 'Refund eligibility is ' }, { op: 'delete' as const, text: '30' }, { op: 'insert' as const, text: '15' }, { op: 'equal' as const, text: ' days.' }] };

function m14Graph(focus: GraphFocus): { ok: true; value: Omit<GraphView, 'ok'> } {
  const src = (occurrence: number, changed: boolean): GraphNode => ({
    id: occurrence > 1 ? `s#${occurrence}:${M14_PAGE}:rules` : `s:${M14_PAGE}:rules`, kind: 'source', pageId: M14_PAGE, sectionKey: 'rules', occurrence, excerpt: 'Refund eligibility is 15 days.',
    pinnedVersions: [1], activePinnedVersions: changed ? [1] : [], changeDetected: changed, latestObservedVersion: 3, checkedAt: CHECKED, pageTitle: M14_TITLE,
  });
  const a4: AssumptionNode = { id: 'a:ctx4:a-1', kind: 'assumption', issueKey: 'CTX-4', text: 'Refund requests are accepted within 30 days of purchase.', status: 'needs-revalidation', pinnedVersion: 1, observedVersion: 3, checkedAt: CHECKED,
    pending: { reason: 'section-changed', observedVersion: 3, suggestion: false, diff: SWAP }, history: [] };
  const a4b: AssumptionNode = { id: 'a:ctx4:a-2', kind: 'assumption', issueKey: 'CTX-4', text: 'Onboarding quotes the second Rules section.', status: 'current', pinnedVersion: 2, observedVersion: 3, checkedAt: CHECKED, history: [] };
  const nodes: GraphNode[] = [
    { id: 'i:ctx4', kind: 'issue', key: 'CTX-4', summary: 'Refund window follows the published policy', project: 'CTX', jiraStatus: 'In Progress', focus: true, contract: 'needs-revalidation' },
    a4, a4b, src(1, true), src(2, true),
    { id: 'i:ctx5', kind: 'issue', key: 'CTX-5', summary: 'Retired refund window rule', project: 'CTX', jiraStatus: 'Done', focus: false },
  ];
  const edges: GraphEdge[] = [
    { id: 'has:a4', kind: 'has', from: 'i:ctx4', to: a4.id }, { id: 'has:a4b', kind: 'has', from: 'i:ctx4', to: a4b.id }, { id: 'dep:a4b', kind: 'depends', from: a4b.id, to: `s#2:${M14_PAGE}:rules` }, { id: 'dep:a4', kind: 'depends', from: a4.id, to: `s:${M14_PAGE}:rules` },
    { id: 'aff:ctx5', kind: 'affects', from: `s:${M14_PAGE}:rules`, to: 'i:ctx5', count: 1, status: 'resolved' },
  ];
  return { ok: true, value: { generatedAt: '2026-12-16T10:00:00.000Z', focus: 'pageId' in focus ? { kind: 'source', pageId: focus.pageId } : { kind: 'issue', key: 'CTX-4' }, nodes, edges, truncated: false, incomplete: false } };
}

const COVERAGE = { kind: 'bounded-preview', pageIndexRows: 300, issues: 25, searchCalls: 40 } as const;
const zero = { assumptions: 0, issues: 0 };
const one = { assumptions: 1, issues: 1 };
let flaky = 0;

export async function demoBlast(r: BlastRequest): Promise<BlastReply> {
  const variant = new URLSearchParams(location.search).get('blast') ?? 'mixed';
  // The first heading answers slowly and the second quickly, so a quick switch from one to the other shows that the late answer is dropped.
  await new Promise((done) => setTimeout(done, r.occurrence === 1 ? (variant === 'slow' ? 1600 : 250) : 120));
  if (variant.startsWith('error:')) return { ok: false, error: variant.slice(6) };
  if (variant === 'flaky' && flaky++ === 0) return { ok: false, error: 'transient' };
  if (r.occurrence === 2) {
    return { ok: true, value: { generatedAt: '2026-12-16T10:00:00.000Z', coverage: COVERAGE, source: { pageId: r.pageId, scope: r.scope, sectionKey: r.sectionKey, occurrence: 2, pageTitle: M14_TITLE, latestObservedVersion: 3, checkedAt: CHECKED },
      counts: { total: one, active: one, requiresReview: zero, historical: zero },
      issues: [{ key: 'CTX-8', summary: 'Second Rules section is quoted in onboarding', project: 'CTX', jiraStatus: 'To Do', assumptions: [{ id: 'a-1', text: 'Onboarding quotes the second Rules section.', dependency: 'active', status: 'current', requiresReview: false, pinnedVersion: 2, observedVersion: 3, evidence: 'e1' }] }],
      evidence: [{ id: 'e1', excerpt: 'Onboarding applies from the first login.' }], truncated: false, incomplete: false } };
  }
  const source = variant === 'empty' ? { pageId: r.pageId, scope: r.scope, sectionKey: r.sectionKey, occurrence: 1 } : { pageId: r.pageId, scope: r.scope, sectionKey: r.sectionKey, occurrence: 1, pageTitle: M14_TITLE, latestObservedVersion: 3, checkedAt: CHECKED };
  const review = { id: 'a-1', text: 'Refund requests are accepted within 30 days of purchase.', dependency: 'active' as const, status: 'needs-revalidation' as const, requiresReview: true, pinnedVersion: 1, observedVersion: 3, evidence: 'e1' };
  const quiet = { ...review, status: 'current' as const, requiresReview: false, evidence: 'e3' };
  const retired = { id: 'a-1', text: 'Refund eligibility is 30 days.', dependency: 'historical' as const, status: 'invalidated' as const, requiresReview: false, pinnedVersion: 1, observedVersion: 3, evidence: 'e2',
    resolution: { kind: 'retired' as const, at: '2026-12-15T09:00:00.000Z' } };
  const ctx4 = { key: 'CTX-4', summary: 'Refund window follows the published policy', project: 'CTX', jiraStatus: 'In Progress', assumptions: [review] };
  const ctx5 = { key: 'CTX-5', summary: 'Retired refund window rule', project: 'CTX', jiraStatus: 'Done', assumptions: [retired] };
  const change = { id: 'e1', change: { reason: 'section-changed' as const, observedVersion: 3, suggestion: false, diff: SWAP } };
  const base = { generatedAt: '2026-12-16T10:00:00.000Z', coverage: COVERAGE, source, truncated: false, incomplete: false };
  switch (variant) {
    case 'empty': return { ok: true, value: { ...base, counts: { total: zero, active: zero, requiresReview: zero, historical: zero }, issues: [], evidence: [] } };
    case 'quiet': return { ok: true, value: { ...base, counts: { total: one, active: one, requiresReview: zero, historical: zero }, issues: [{ ...ctx4, assumptions: [quiet] }], evidence: [{ id: 'e3', excerpt: 'Refund eligibility is 15 days.' }] } };
    case 'historical': return { ok: true, value: { ...base, counts: { total: one, active: zero, requiresReview: zero, historical: one }, issues: [ctx5], evidence: [{ id: 'e2', excerpt: 'Refund eligibility is 30 days.' }] } };
    default: {
      const counts = { total: { assumptions: 2, issues: 2 }, active: one, requiresReview: one, historical: one };
      const evidence = [variant === 'omitted' ? { id: 'e1', omitted: true as const } : change, { id: 'e2', excerpt: 'Refund eligibility is 30 days.' }];
      return { ok: true, value: { ...base, counts, issues: [ctx5, ctx4], evidence, truncated: variant === 'truncated' || variant === 'omitted', incomplete: variant === 'incomplete' } };
    }
  }
}
