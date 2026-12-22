// Presentation logic for the Blast Radius preview in the dependency graph Frame. Pure and tested.
// The Frame bundle imports this file, so it must stay free of Node and Forge imports (type-only imports from the contract are
// erased). It words and arranges what getBlastRadius returned; it never adds a dependency, a count, a score or a claim of its own.
import type { BlastAssumption, BlastEvidence, BlastRadiusView, BlastRequest } from '../contract/blast';
import type { AssumptionNode, GraphEdge, GraphNode, GraphView, IssueNode, SourceNode } from '../contract/graph';
import { jiraHref, statusKey, statusLabel, STATUS_MARK, STATUS_ORDER, type StatusKey } from './graph-model';
import { absoluteTime, REASON_TEXT, UNVERIFIABLE_TEXT } from './view-model';

/** What a resolver reply carries: the view without its `ok` marker. */
export type BlastData = Omit<BlastRadiusView, 'ok'>;
export type BlastReply = { ok: true; value: BlastData } | { ok: false; error: string };

/** Shown on every successful preview, whatever it returned. */
export const BLAST_DISCLOSURE = 'Preview: some issues you can see may not be listed.';
export const BLAST_EMPTY = 'No dependants found in this preview.';

const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

// ---- request identity -----------------------------------------------------------------------------------------------
const PAGE_ID = /^\d{1,20}$/;

/**
 * The request for one source node, from the node's own identity: page id, section key and occurrence. Never from the
 * displayed title. A whole page has an empty key; a heading never does. Only a readable source node has one. The rules are
 * the resolver's (parseBlastRequest), and a test keeps the two in step, so a request built here is never refused as malformed.
 */
export function blastRequestOf(n: GraphNode): BlastRequest | null {
  if (n.kind !== 'source') return null;
  const { pageId, sectionKey, occurrence } = n;
  const scope = sectionKey === '' ? 'page' : 'section';
  if (!PAGE_ID.test(pageId) || sectionKey.length > 2000) return null;
  if (!Number.isSafeInteger(occurrence) || occurrence < 1 || occurrence > 1000) return null;
  if (scope === 'page' && occurrence !== 1) return null;
  return { pageId, scope, sectionKey, occurrence };
}

export const blastKey = (r: BlastRequest): string => `${r.pageId}|${r.scope}|${r.occurrence}|${r.sectionKey}`;
const sameSource = (r: BlastRequest, s: BlastData['source']): boolean => r.pageId === s.pageId && r.scope === s.scope && r.sectionKey === s.sectionKey && r.occurrence === s.occurrence;

// ---- summary --------------------------------------------------------------------------------------------------------
export interface Metric { id: 'active-issues' | 'review-issues' | 'review-assumptions' | 'historical'; label: string; value: number; detail: string }

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Four counts, each taken from the reply as it is. They describe what was listed, not what exists, and they overlap on
 * purpose (an issue can be in several), so there is no total.
 */
export function blastMetrics(v: Pick<BlastData, 'counts'>): Metric[] {
  const c = v.counts;
  return [
    { id: 'active-issues', label: 'Listed active dependent issues', value: c.active.issues, detail: `${plural(c.active.assumptions, 'active assumption', 'active assumptions')}. An active dependency is not necessarily affected.` },
    { id: 'review-issues', label: 'Listed issues requiring review', value: c.requiresReview.issues, detail: 'A change was detected in this section.' },
    { id: 'review-assumptions', label: 'Listed assumptions requiring review', value: c.requiresReview.assumptions, detail: 'Waiting for a person to confirm or invalidate.' },
    { id: 'historical', label: 'Listed historical dependencies', value: c.historical.assumptions, detail: `Retired or superseded, in ${plural(c.historical.issues, 'issue', 'issues')}. Not counted as active.` },
  ];
}

/** Listed active assumptions by state, so Invalidated and Unverifiable stay distinct from Needs review. */
export function activeBreakdown(v: Pick<BlastData, 'issues'>): { key: StatusKey; label: string; count: number }[] {
  const n = new Map<StatusKey, number>();
  for (const i of v.issues) for (const a of i.assumptions) if (a.dependency === 'active') n.set(a.status, (n.get(a.status) ?? 0) + 1);
  return STATUS_ORDER.filter((k) => n.has(k)).map((k) => ({ key: k, label: STATUS_MARK[k].label, count: n.get(k)! }));
}

export type BlastPhase = 'empty' | 'review' | 'no-review' | 'historical-only';
export function blastPhase(v: Pick<BlastData, 'counts' | 'issues'>): BlastPhase {
  if (!v.issues.length) return 'empty';
  if (v.counts.requiresReview.assumptions > 0) return 'review';
  return v.counts.active.assumptions > 0 ? 'no-review' : 'historical-only';
}

/** One plain sentence for the phase. It describes what was listed and never says anything is safe or complete. */
export const PHASE_TEXT: Record<BlastPhase, string> = {
  empty: BLAST_EMPTY,
  review: 'A change was detected in this section. The listed assumptions wait for a person to review them in Jira.',
  'no-review': 'The listed issues depend on this section. None of the listed assumptions has a detected change.',
  'historical-only': 'The listed issues only have historical dependencies on this section. None is active.',
};

// ---- notices --------------------------------------------------------------------------------------------------------
export interface Notice { id: 'truncated' | 'incomplete' | 'omitted'; text: string; retry: boolean }

/** No number in any of them: a count here could reveal a record the viewer cannot see. */
export function blastNotices(v: Pick<BlastData, 'truncated' | 'incomplete' | 'evidence'>): Notice[] {
  const out: Notice[] = [];
  if (v.truncated) out.push({ id: 'truncated', text: 'Some authorized issues or evidence may have been omitted from this preview.', retry: false });
  if (v.incomplete) out.push({ id: 'incomplete', text: 'Part of this preview could not be read. Retry to load it again.', retry: true });
  if (v.evidence.some((e) => e.omitted)) out.push({ id: 'omitted', text: 'Some evidence was left out to keep the preview small. Open the issue in Jira to see it.', retry: false });
  return out;
}

// ---- evidence -------------------------------------------------------------------------------------------------------
export type EvidenceKind = 'change' | 'excerpt' | 'omitted' | 'none';
const kindOf = (e: BlastEvidence | undefined): EvidenceKind => (!e ? 'none' : e.omitted ? 'omitted' : e.change ? 'change' : e.excerpt !== undefined ? 'excerpt' : 'none');
const byId = (v: Pick<BlastData, 'evidence'>) => new Map(v.evidence.map((e) => [e.id, e]));

export const LATEST_NOTE = 'The latest version ContextLock has observed. It is not necessarily the live Confluence version.';

export interface SourceFacts {
  page: string; section: string; occurrence: number; pinned: string | null; earlier: string | null;
  latestObserved: string | null; latestNote: string; checkedAt: string | null;
}

/** The facts about the source, from the assumptions listed, so each is absent when nothing is listed. */
export function sourceFacts(v: Pick<BlastData, 'source' | 'issues'>): SourceFacts {
  const all = v.issues.flatMap((i) => i.assumptions);
  const pins = (list: BlastAssumption[]) => [...new Set(list.map((a) => a.pinnedVersion))].sort((a, b) => a - b).map((n) => `v${n}`);
  const active = pins(all.filter((a) => a.dependency === 'active'));
  const old = pins(all.filter((a) => a.dependency === 'historical')).filter((p) => !active.includes(p));
  const s = v.source;
  return {
    page: s.pageTitle ?? `Page ${s.pageId}`, section: s.sectionKey || 'Whole page', occurrence: s.occurrence,
    pinned: active.length ? active.join(', ') : null, earlier: old.length ? old.join(', ') : null,
    latestObserved: s.latestObservedVersion !== undefined ? `v${s.latestObservedVersion}` : null, latestNote: LATEST_NOTE,
    checkedAt: s.checkedAt ? absoluteTime(s.checkedAt) : null,
  };
}

export interface EvidenceUser { issueKey: string; assumptionId: string; text: string; pinned: number; historical: boolean }
export interface EvidenceEntry {
  id: string; kind: EvidenceKind; users: EvidenceUser[];
  reasonText?: string; observedVersion?: number; suggestion?: boolean; diff?: NonNullable<BlastEvidence['change']>['diff']; excerpt?: string;
}

/** One entry per distinct baseline. Which assumptions rest on it is listed with it; the entries are never merged into one diff. */
export function evidenceEntries(v: Pick<BlastData, 'evidence' | 'issues'>): EvidenceEntry[] {
  const users = new Map<string, EvidenceUser[]>();
  for (const i of v.issues) for (const a of i.assumptions) {
    users.set(a.evidence, [...(users.get(a.evidence) ?? []), { issueKey: i.key, assumptionId: a.id, text: a.text, pinned: a.pinnedVersion, historical: a.dependency === 'historical' }]);
  }
  return v.evidence.map((e): EvidenceEntry => {
    const base = { id: e.id, kind: kindOf(e), users: users.get(e.id) ?? [] };
    if (e.change) return { ...base, reasonText: REASON_TEXT[e.change.reason], observedVersion: e.change.observedVersion, suggestion: e.change.suggestion, ...(e.change.diff ? { diff: e.change.diff } : {}) };
    return e.excerpt !== undefined && !e.omitted ? { ...base, excerpt: e.excerpt } : base;
  });
}

// ---- affected issue list --------------------------------------------------------------------------------------------
export interface AssumptionRow {
  /** The graph node id, so the list and the graph select the same thing. */
  id: string; assumptionId: string; text: string; state: StatusKey; label: string;
  historical: boolean; requiresReview: boolean; pinned: number; observed: number; evidenceId: string; evidence: EvidenceKind;
  unverifiable?: string; followUp?: string;
}
export interface IssueRow {
  id: string; key: string; summary: string; project: string; jiraStatus: string; href: string | null;
  /** Worst state among its active assumptions on this section; Resolved when only closed ones are listed. */
  context: StatusKey; needsReview: boolean; evidence: EvidenceKind;
  active: AssumptionRow[]; historical: AssumptionRow[];
}

export const issueNodeId = (key: string) => `i:${key}`;
export const assumptionNodeId = (key: string, id: string) => `a:${key}:${id}`;

export function blastIssues(v: Pick<BlastData, 'issues' | 'evidence'>): IssueRow[] {
  const ev = byId(v);
  const rows = v.issues.map((i): IssueRow => {
    const toRow = (a: BlastAssumption): AssumptionRow => ({
      id: assumptionNodeId(i.key, a.id), assumptionId: a.id, text: a.text, state: statusKey(a), label: statusLabel(a), historical: a.dependency === 'historical',
      requiresReview: a.requiresReview, pinned: a.pinnedVersion, observed: a.observedVersion, evidenceId: a.evidence, evidence: kindOf(ev.get(a.evidence)),
      ...(a.unverifiableReason ? { unverifiable: UNVERIFIABLE_TEXT[a.unverifiableReason] } : {}), ...(a.followUpIssueKey ? { followUp: a.followUpIssueKey } : {}),
    });
    const order = (x: AssumptionRow, y: AssumptionRow) => STATUS_ORDER.indexOf(x.state) - STATUS_ORDER.indexOf(y.state) || natural(x.assumptionId, y.assumptionId);
    const all = i.assumptions.map(toRow);
    const active = all.filter((a) => !a.historical).sort(order);
    const kinds = all.map((a) => a.evidence);
    return {
      id: issueNodeId(i.key), key: i.key, summary: i.summary, project: i.project, jiraStatus: i.jiraStatus, href: jiraHref(i.key),
      context: active.length ? active.map((a) => a.state).sort((x, y) => STATUS_ORDER.indexOf(x) - STATUS_ORDER.indexOf(y))[0]! : 'resolved',
      needsReview: active.some((a) => a.requiresReview),
      evidence: kinds.includes('omitted') ? 'omitted' : kinds.includes('change') ? 'change' : kinds.includes('excerpt') ? 'excerpt' : 'none',
      active, historical: all.filter((a) => a.historical).sort(order),
    };
  });
  const rank = (r: IssueRow) => (r.needsReview ? 0 : r.active.length ? 1 : 2);
  return rows.sort((a, b) => rank(a) - rank(b) || natural(a.key, b.key));
}

// ---- graph ----------------------------------------------------------------------------------------------------------
export type BlastGraph = Omit<GraphView, 'ok'> & { historicalEdges: ReadonlySet<string> };

/**
 * The reply as the graph the Frame already draws: listed issues, their assumptions on this section, and the selected
 * source. Only `has` and `depends` edges exist, so no dependency beyond these is implied. An empty reply has no graph.
 */
export function blastGraph(v: BlastData, sourceId: string): BlastGraph {
  const ev = byId(v);
  const nodes: GraphNode[] = []; const edges: GraphEdge[] = []; const historical = new Set<string>();
  const all = v.issues.flatMap((i) => i.assumptions);
  if (all.length) {
    const s = v.source;
    const pins = (list: BlastAssumption[]) => [...new Set(list.map((a) => a.pinnedVersion))].sort((a, b) => a - b);
    const source: SourceNode = {
      id: sourceId, kind: 'source', pageId: s.pageId, sectionKey: s.sectionKey, occurrence: s.occurrence,
      pinnedVersions: pins(all), activePinnedVersions: pins(all.filter((a) => a.dependency === 'active')),
      changeDetected: v.counts.requiresReview.assumptions > 0, latestObservedVersion: s.latestObservedVersion ?? Math.max(...all.map((a) => a.observedVersion)),
      ...(s.checkedAt ? { checkedAt: s.checkedAt } : {}), ...(s.pageTitle !== undefined ? { pageTitle: s.pageTitle } : {}),
    };
    nodes.push(source);
    for (const i of v.issues) {
      const issue: IssueNode = { id: issueNodeId(i.key), kind: 'issue', key: i.key, summary: i.summary, project: i.project, jiraStatus: i.jiraStatus, focus: false };
      nodes.push(issue);
      for (const a of i.assumptions) {
        const e = ev.get(a.evidence);
        const n: AssumptionNode = {
          id: assumptionNodeId(i.key, a.id), kind: 'assumption', issueKey: i.key, text: a.text, status: a.status, pinnedVersion: a.pinnedVersion, observedVersion: a.observedVersion,
          ...(s.checkedAt ? { checkedAt: s.checkedAt } : {}), ...(a.resolution ? { resolution: a.resolution } : {}), ...(a.unverifiableReason ? { unverifiableReason: a.unverifiableReason } : {}),
          ...(e?.change ? { pending: { reason: e.change.reason, observedVersion: e.change.observedVersion, suggestion: e.change.suggestion, ...(e.change.diff ? { diff: e.change.diff } : {}) } } : {}),
          ...(a.followUpIssueKey ? { followUpIssueKey: a.followUpIssueKey } : {}), history: [],
        };
        nodes.push(n);
        edges.push({ id: `has:${n.id}`, kind: 'has', from: issue.id, to: n.id });
        edges.push({ id: `dep:${n.id}`, kind: 'depends', from: n.id, to: sourceId });
        if (a.dependency === 'historical') historical.add(`dep:${n.id}`);
      }
    }
  }
  return { generatedAt: v.generatedAt, focus: { kind: 'source', pageId: v.source.pageId }, nodes, edges, truncated: v.truncated, incomplete: v.incomplete, historicalEdges: historical };
}

// ---- errors ---------------------------------------------------------------------------------------------------------
export interface BlastErrorText { title: string; text: string; retry: boolean }
const ERRORS: Record<string, BlastErrorText> = {
  'not-found': { title: 'This section is not available', text: 'The page does not exist, or you cannot access it.', retry: false },
  forbidden: { title: 'Jira search is not available to you', text: 'ContextLock searches Jira as you, and Jira refused.', retry: false },
  transient: { title: 'The preview did not load', text: 'Jira or Confluence did not respond in time. Nothing is shown rather than something wrong. Try again.', retry: true },
  'bad-request': { title: 'This source cannot be previewed', text: 'Go back to the graph and select the section again.', retry: false },
  'request-rejected': { title: 'The request was not accepted', text: 'Reload the page and try again.', retry: false },
};
export const blastError = (code: string): BlastErrorText => ERRORS[code] ?? { title: 'Something went wrong', text: 'The preview could not be shown. Try again.', retry: true };

// ---- request lifecycle ----------------------------------------------------------------------------------------------
export type BlastState =
  | { phase: 'idle' }
  | { phase: 'loading'; ticket: number; request: BlastRequest }
  | { phase: 'ready'; ticket: number; request: BlastRequest; view: BlastData }
  | { phase: 'error'; ticket: number; request: BlastRequest; error: string };
export type BlastAction =
  | { type: 'start'; ticket: number; request: BlastRequest }
  | { type: 'result'; ticket: number; reply: BlastReply }
  | { type: 'close' };
export const IDLE: BlastState = { phase: 'idle' };

/**
 * One preview at a time. Starting clears whatever was shown, so one source's evidence is never visible under another's name.
 * An answer counts only if it belongs to the latest start and describes the source that was asked for.
 */
export function blastReducer(s: BlastState, a: BlastAction): BlastState {
  if (a.type === 'close') return IDLE;
  if (a.type === 'start') return { phase: 'loading', ticket: a.ticket, request: a.request };
  if (s.phase !== 'loading' || s.ticket !== a.ticket) return s;
  if (!a.reply.ok) return { phase: 'error', ticket: s.ticket, request: s.request, error: a.reply.error };
  if (!sameSource(s.request, a.reply.value.source)) return { phase: 'error', ticket: s.ticket, request: s.request, error: 'internal-error' };
  return { phase: 'ready', ticket: s.ticket, request: s.request, view: a.reply.value };
}
