// Read-only dependency graph for one issue or one Confluence page. Every node and edge is built from stored records
// (assumptions, their anchors, the audit trail); nothing is inferred. The authorization order is the one in dashboard.ts:
//   1. an issue is only used after a Jira search as the invoking user returned it
//   2. a source (page, section, version, excerpt) is only described when the viewer can read the page
//   3. everything else is redacted through the same assumptionViews()/auditViews() as the issue panel
//
// A source the viewer cannot read becomes an anonymous leaf: its node id is derived from the issue and assumption ids
// (never from the page), and no two leaves are ever linked, so a hidden page cannot be correlated across issues.
//
// Risk is never propagated. An edge exists only where a stored assumption points at a stored anchor, or where a person
// recorded that one assumption superseded another.
import { InvalidRecordError } from './validate';
import { assumptionViews, auditViews, withVisibleFollowUps, type AssumptionView, type AuditEventView } from './service';
import { contractStatus, type Assumption, type AssumptionStatus, type AuditAction, type ContractStatus, type ExcerptDiff, type ChangeReason, type ResolutionKind } from './model';
import { authorize, buildKeyJql, pool, ISSUE_KEY, READ_CONCURRENCY, TIME_BUDGET_MS, type DashboardDeps } from './dashboard';
import type { IssueSummary } from '../integration/ports';

export const MAX_GRAPH_NODES = 100;
/** Issues other than the focus that are read for one graph. */
export const MAX_RELATED_ISSUES = 25;
/** kvs pages (100 rows) read to find the issues that share a page. */
export const PAGE_LOOKUP_PAGES = 3;
const PAGE_ID = /^\d{1,20}$/;
const ISSUE_ID = PAGE_ID; // Jira and Confluence ids have the same shape
const HISTORY_LIMIT = 12;

export type GraphFocus = { issueKey: string } | { pageId: string };

export interface HistoryItem { id: string; at: string; action: AuditAction; actor: string; reason?: string; fromVersion?: number; toVersion?: number }

export interface IssueNode {
  id: string; kind: 'issue'; key: string; summary: string; project: string; jiraStatus: string; focus: boolean;
  contract?: Exclude<ContractStatus, 'empty'>;
}
export interface AssumptionNode {
  id: string; kind: 'assumption'; issueKey: string; text: string; status: AssumptionStatus;
  /** Present when a person closed the assumption out. The status stays Invalidated. */
  resolution?: { kind: ResolutionKind; supersededBy?: string; at: string };
  unverifiableReason?: AssumptionView['unverifiableReason'];
  /** Only for a readable source. */
  pinnedVersion?: number; observedVersion?: number; checkedAt?: string;
  pending?: { reason: ChangeReason; observedVersion: number; suggestion: boolean; diff?: ExcerptDiff };
  followUpIssueKey?: string;
  /** Newest first, already redacted by the panel's rules. */
  history: HistoryItem[];
}
export interface SourceNode {
  id: string; kind: 'source'; pageId: string; sectionKey: string;
  /** Which section with that key: 1 for the first heading of that name. Two sections with one heading are two sources. */
  occurrence: number;
  excerpt?: string;
  /** Every version any assumption on this section pinned, including closed ones. History, not risk. */
  pinnedVersions: number[];
  /** Versions pinned by assumptions that are still open. Shown as facts; a version number alone never marks a source as changed. */
  activePinnedVersions: number[];
  /** True when ContextLock detected that the section changed and an open assumption on it waits for a person (status needs-revalidation). A newer page version alone is not a change: the section may be untouched. */
  changeDetected: boolean;
  latestObservedVersion: number; checkedAt?: string;
  /** Confluence page title, read as the viewer. Only for a page the viewer can read; omitted when the lookup fails. */
  pageTitle?: string;
}
/** A source the viewer cannot read. Carries nothing about it. */
export interface HiddenNode { id: string; kind: 'hidden' }
export type GraphNode = IssueNode | AssumptionNode | SourceNode | HiddenNode;

export type EdgeKind = 'has' | 'depends' | 'supersedes' | 'affects';
export interface GraphEdge {
  id: string; kind: EdgeKind; from: string; to: string;
  /** For 'affects': how many of that issue's assumptions are pinned to the section, and their worst status. */
  count?: number; status?: AssumptionStatus | 'resolved';
}

export interface GraphView {
  ok: true;
  generatedAt: string;
  focus: { kind: 'issue'; key: string } | { kind: 'source'; pageId: string };
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** True when the node cap or the related-issue cap left something out. */
  truncated: boolean;
  /** True when part of the answer is missing for another reason: a Jira batch failed or a stored record was unreadable. */
  incomplete: boolean;
}
export type GraphError = { ok: false; error: 'bad-request' | 'forbidden' | 'transient' | 'not-found' };

// ---- builder --------------------------------------------------------------------------------------------------------
class Builder {
  nodes = new Map<string, GraphNode>();
  edges = new Map<string, GraphEdge>();
  truncated = false;
  /** Adds a node unless the cap is reached. A node that is already there is kept. */
  node(n: GraphNode): boolean {
    if (this.nodes.has(n.id)) return true;
    if (this.nodes.size >= MAX_GRAPH_NODES) { this.truncated = true; return false; }
    this.nodes.set(n.id, n);
    return true;
  }
  edge(e: GraphEdge): void {
    if (this.nodes.has(e.from) && this.nodes.has(e.to)) this.edges.set(e.id, e);
  }
}

const issueNodeId = (issueId: string) => `i:${issueId}`;
const assumptionNodeId = (issueId: string, id: string) => `a:${issueId}:${id}`;
const hiddenNodeId = (issueId: string, id: string) => `h:${issueId}:${id}`;
/**
 * The first occurrence keeps the id it has always had. A later one gets its own prefix, `s#n:`, because a key is free
 * text: a suffix on the key could equal another heading's literal key ("Rules#2"). The page id is digits only, so
 * within each prefix the first colon-delimited part ends the page id and the rest is the key.
 */
const sourceNodeId = (pageId: string, key: string, occurrence: number) => (occurrence > 1 ? `s#${occurrence}:${pageId}:${key}` : `s:${pageId}:${key}`);

const worst = (a: AssumptionStatus | 'resolved', b: AssumptionStatus | 'resolved'): AssumptionStatus | 'resolved' => {
  const order = ['needs-revalidation', 'source-deleted', 'unverifiable', 'invalidated', 'current', 'resolved'];
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
};
const statusOf = (v: AssumptionView): AssumptionStatus | 'resolved' => (v.resolution ? 'resolved' : v.status);

function history(events: readonly AuditEventView[], assumptionId: string): HistoryItem[] {
  return events.filter((e) => e.assumptionId === assumptionId).slice(0, HISTORY_LIMIT).map((e) => ({
    id: e.id, at: e.at, action: e.action, actor: e.actor.kind === 'user' ? e.actor.accountId : 'system',
    ...(e.reason !== undefined ? { reason: e.reason } : {}),
    ...(e.fromVersion !== undefined ? { fromVersion: e.fromVersion } : {}),
    ...(e.toVersion !== undefined ? { toVersion: e.toVersion } : {}),
  }));
}

interface IssueData { issue: IssueSummary; views: AssumptionView[]; events: AuditEventView[] }

/** Adds one issue's assumptions, their sources and the supersession edges between them. */
function addIssue(b: Builder, d: IssueData, onlyPage?: string): void {
  const iid = issueNodeId(d.issue.id);
  const status = contractStatus(d.views);
  if (!b.node({
    id: iid, kind: 'issue', key: d.issue.key, summary: d.issue.summary, project: d.issue.project, jiraStatus: d.issue.jiraStatus,
    focus: onlyPage === undefined, ...(status !== 'empty' ? { contract: status } : {}),
  })) return;
  for (const v of d.views) {
    if (onlyPage !== undefined && v.pageId !== onlyPage) continue; // source focus: only the assumptions on that page
    const aid = assumptionNodeId(d.issue.id, v.id);
    const ok = b.node({
      id: aid, kind: 'assumption', issueKey: d.issue.key, text: v.text, status: v.status,
      ...(v.resolution ? { resolution: v.resolution } : {}), ...(v.unverifiableReason ? { unverifiableReason: v.unverifiableReason } : {}),
      ...(v.pageVersion !== undefined ? { pinnedVersion: v.pageVersion } : {}),
      ...(v.lastObservedVersion !== undefined ? { observedVersion: v.lastObservedVersion } : {}),
      ...(v.sourceCheckedAt !== undefined ? { checkedAt: v.sourceCheckedAt } : {}),
      ...(v.pending ? { pending: { reason: v.pending.reason, observedVersion: v.pending.observedVersion, suggestion: v.pending.suggestion, ...(v.pending.diff ? { diff: v.pending.diff } : {}) } } : {}),
      ...(v.followUpIssueKey ? { followUpIssueKey: v.followUpIssueKey } : {}),
      history: history(d.events, v.id),
    });
    if (!ok) continue;
    b.edge({ id: `has:${aid}`, kind: 'has', from: iid, to: aid });
    if (v.redacted || v.pageId === undefined) {
      const hid = hiddenNodeId(d.issue.id, v.id);
      if (b.node({ id: hid, kind: 'hidden' })) b.edge({ id: `dep:${aid}`, kind: 'depends', from: aid, to: hid });
    } else {
      const occurrence = v.sectionOccurrence ?? 1;
      const sid = sourceNodeId(v.pageId, v.sectionKey ?? '', occurrence);
      const detected = v.resolution === undefined && v.status === 'needs-revalidation';
      const existing = b.nodes.get(sid) as SourceNode | undefined;
      if (existing) {
        if (v.pageVersion !== undefined && !existing.pinnedVersions.includes(v.pageVersion)) existing.pinnedVersions = [...existing.pinnedVersions, v.pageVersion].sort((x, y) => x - y);
        if (v.resolution === undefined && v.pageVersion !== undefined && !existing.activePinnedVersions.includes(v.pageVersion)) existing.activePinnedVersions = [...existing.activePinnedVersions, v.pageVersion].sort((x, y) => x - y);
        if (detected) existing.changeDetected = true;
        existing.latestObservedVersion = Math.max(existing.latestObservedVersion, v.lastObservedVersion ?? 0);
        if (v.sourceCheckedAt !== undefined && (existing.checkedAt === undefined || v.sourceCheckedAt < existing.checkedAt)) existing.checkedAt = v.sourceCheckedAt;
      } else {
        b.node({
          id: sid, kind: 'source', pageId: v.pageId, sectionKey: v.sectionKey ?? '', occurrence, changeDetected: detected, ...(v.excerpt !== undefined ? { excerpt: v.excerpt } : {}),
          pinnedVersions: v.pageVersion !== undefined ? [v.pageVersion] : [],
          activePinnedVersions: v.pageVersion !== undefined && v.resolution === undefined ? [v.pageVersion] : [], latestObservedVersion: v.lastObservedVersion ?? 0,
          ...(v.sourceCheckedAt !== undefined ? { checkedAt: v.sourceCheckedAt } : {}),
        });
      }
      b.edge({ id: `dep:${aid}`, kind: 'depends', from: aid, to: sid });
    }
  }
  for (const v of d.views) {
    if (v.resolution?.kind === 'superseded' && v.resolution.supersededBy !== undefined) {
      const from = assumptionNodeId(d.issue.id, v.id); const to = assumptionNodeId(d.issue.id, v.resolution.supersededBy);
      b.edge({ id: `sup:${from}`, kind: 'supersedes', from, to });
    }
  }
}

// ---- reads ----------------------------------------------------------------------------------------------------------
async function readIssue(deps: DashboardDeps, issue: IssueSummary, readableFor: (pageIds: string[]) => Promise<ReadonlySet<string>>): Promise<IssueData | 'record-error'> {
  try {
    const stored = await deps.store.assumptionsOf(issue.id);
    const pageIds = [...new Set(stored.map((a) => a.source.pageId))];
    const readable = await readableFor(pageIds);
    const checks = await deps.store.checkedAt(pageIds);
    const views = assumptionViews(stored, readable, checks, Date.parse(deps.now()));
    await withVisibleFollowUps(deps, views);
    const events = auditViews(await deps.store.audit(issue.id), stored as Assumption[], readable);
    return { issue, views, events };
  } catch (err) {
    if (err instanceof InvalidRecordError) return 'record-error';
    throw err;
  }
}

/**
 * Issue ids with an assumption on the page, bounded. The result is NOT authorized yet. With `pinned`, only issues with a matching
 * assumption are returned (open or closed), plus issues with a record here that cannot be read, so a viewer who may see one is told.
 */
export async function issuesOnPage(deps: DashboardDeps, pageId: string, stop: () => boolean, pinned?: (a: Assumption) => boolean): Promise<{ ids: string[]; more: boolean }> {
  const window = async (cursor: string | undefined): Promise<{ issueIds: string[]; nextCursor?: string }> => {
    if (!pinned) return deps.store.issuesForPage(pageId, cursor);
    const r = await deps.store.assumptionsForPage(pageId, cursor);
    return { issueIds: [...r.assumptions.filter(pinned).map((a) => a.issueId), ...r.unreadable], ...(r.nextCursor !== undefined ? { nextCursor: r.nextCursor } : {}) };
  };
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < PAGE_LOOKUP_PAGES; i++) {
    if (stop()) return { ids: [...ids], more: true };
    const r = await window(cursor);
    // A broken row can carry any string; only an id may reach the JQL.
    r.issueIds.forEach((x) => { if (ISSUE_ID.test(x)) ids.add(x); });
    cursor = r.nextCursor;
    if (cursor === undefined) return { ids: [...ids], more: false };
  }
  return { ids: [...ids], more: true };
}

export function parseFocus(input: { issueKey?: unknown; pageId?: unknown }): GraphFocus | null {
  const hasKey = input.issueKey !== undefined; const hasPage = input.pageId !== undefined;
  if (hasKey === hasPage) return null; // exactly one
  if (hasKey) {
    const k = typeof input.issueKey === 'string' ? input.issueKey.trim().toUpperCase() : '';
    return ISSUE_KEY.test(k) ? { issueKey: k } : null;
  }
  return typeof input.pageId === 'string' && PAGE_ID.test(input.pageId) ? { pageId: input.pageId } : null;
}

/** Adds Confluence page titles to source nodes. Display only: every source node is a page the viewer may read, and a failed lookup leaves the node as it was. */
async function addTitles(deps: DashboardDeps, nodes: GraphNode[]): Promise<void> {
  if (!deps.confluence) return;
  const sources = nodes.filter((n): n is SourceNode => n.kind === 'source');
  const pageIds = [...new Set(sources.map((s) => s.pageId))];
  if (!pageIds.length) return;
  const titles = await deps.confluence.getPageTitles(pageIds, 'user').catch(() => new Map<string, string>());
  for (const s of sources) { const t = titles.get(s.pageId); if (t !== undefined) s.pageTitle = t; }
}

export async function getGraph(deps: DashboardDeps, focus: GraphFocus): Promise<GraphView | GraphError> {
  const b = new Builder();
  let incomplete = false;
  // Execution budget (same as the dashboard). Once spent, no further reads start and the answer says it is incomplete.
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const overBudget = (): boolean => clock() - started > TIME_BUDGET_MS;
  // Flag rule: `truncated` and `incomplete` are set only from facts the viewer is already allowed to see (the count of related issues
  // they may browse, a failed read of an issue they may browse, the time budget). The installation-wide index overflow and the
  // Jira search cap depend on how many issues the viewer cannot see, so they never set a flag: otherwise the flags would reveal that
  // many hidden records pin a page. The UI states the bound in constant text instead.
  // One permission check per set of page ids, as the invoking user; remembered so a page is never asked twice.
  const asked = new Map<string, boolean>();
  const readableFor = async (pageIds: string[]): Promise<ReadonlySet<string>> => {
    const fresh = pageIds.filter((p) => !asked.has(p));
    if (fresh.length) { const ok = await deps.permissions.readablePages(fresh); for (const p of fresh) asked.set(p, ok.has(p)); }
    return new Set(pageIds.filter((p) => asked.get(p) === true));
  };

  if ('issueKey' in focus) {
    const r = await deps.jira.searchIssues(buildKeyJql(focus.issueKey), 'user');
    if (r.kind === 'unavailable') return { ok: false, error: 'forbidden' };
    if (r.kind === 'transient') return { ok: false, error: 'transient' };
    const issue = r.kind === 'ok' ? r.issues[0] : undefined;
    if (!issue) return { ok: false, error: 'not-found' }; // hidden and missing look the same
    const data = await readIssue(deps, issue, readableFor);
    if (data === 'record-error') return { ok: false, error: 'transient' };
    addIssue(b, data);

    // Directly affected issues: other issues pinned to the same section of a page this viewer can read.
    const sources = [...b.nodes.values()].filter((n): n is SourceNode => n.kind === 'source');
    const pageIds = [...new Set(sources.map((s) => s.pageId))];
    const candidates = new Map<string, Set<string>>(); // issue id -> page ids
    for (const pageId of pageIds) {
      const found = await issuesOnPage(deps, pageId, overBudget, (a) =>
        sources.some((s) => s.pageId === pageId && s.sectionKey === a.source.anchor.key && s.occurrence === a.source.anchor.occurrence));
      for (const id of found.ids) if (id !== issue.id) candidates.set(id, new Set([...(candidates.get(id) ?? []), pageId]));
    }
    if (candidates.size) {
      const all = [...candidates.keys()];
      if (overBudget()) incomplete = true;
      const gate = overBudget() ? { found: new Map<string, IssueSummary>(), transient: false } : await authorize(deps, all, undefined);
      if ('error' in gate && gate.error) return { ok: false, error: gate.error };
      if (gate.transient) incomplete = true; // a failed Jira call is not about visibility, so saying so reveals nothing
      const related = [...gate.found.values()].sort((x, y) => x.key.localeCompare(y.key, 'en', { numeric: true }));
      if (related.length > MAX_RELATED_ISSUES) b.truncated = true;
      const reads: IssueData[] = [];
      await pool(related.slice(0, MAX_RELATED_ISSUES), READ_CONCURRENCY, async (other) => {
        if (overBudget()) { incomplete = true; return; }
        const d = await readIssue(deps, other, readableFor);
        if (d === 'record-error') incomplete = true; else reads.push(d);
      });
      reads.sort((x, y) => x.issue.key.localeCompare(y.issue.key, 'en', { numeric: true }));
      for (const d of reads) {
        for (const s of sources) {
          const matching = d.views.filter((v) => !v.redacted && v.pageId === s.pageId && (v.sectionKey ?? '') === s.sectionKey && (v.sectionOccurrence ?? 1) === s.occurrence);
          if (!matching.length) continue;
          const iid = issueNodeId(d.issue.id);
          if (!b.node({ id: iid, kind: 'issue', key: d.issue.key, summary: d.issue.summary, project: d.issue.project, jiraStatus: d.issue.jiraStatus, focus: false })) break;
          b.edge({ id: `aff:${s.id}:${iid}`, kind: 'affects', from: s.id, to: iid, count: matching.length, status: matching.map(statusOf).reduce(worst) });
        }
      }
    }
    if (overBudget()) incomplete = true;
    await addTitles(deps, [...b.nodes.values()]);
    return { ok: true, generatedAt: deps.now(), focus: { kind: 'issue', key: issue.key }, nodes: [...b.nodes.values()], edges: [...b.edges.values()], truncated: b.truncated, incomplete };
  }

  // Source focus. A page the viewer cannot read is "not found": nothing about it, not even that it is pinned, is returned.
  if (!(await readableFor([focus.pageId])).has(focus.pageId)) return { ok: false, error: 'not-found' };
  const found = await issuesOnPage(deps, focus.pageId, overBudget);
  if (!found.ids.length) return { ok: false, error: 'not-found' };
  const gate = await authorize(deps, found.ids, undefined);
  if (gate.error) return { ok: false, error: gate.error };
  if (gate.transient) incomplete = true;
  const issues = [...gate.found.values()].sort((x, y) => x.key.localeCompare(y.key, 'en', { numeric: true }));
  if (issues.length > MAX_RELATED_ISSUES) b.truncated = true;
  const reads: IssueData[] = [];
  await pool(issues.slice(0, MAX_RELATED_ISSUES), READ_CONCURRENCY, async (i) => {
    if (overBudget()) { incomplete = true; return; }
    const d = await readIssue(deps, i, readableFor);
    if (d === 'record-error') incomplete = true; else reads.push(d);
  });
  reads.sort((x, y) => x.issue.key.localeCompare(y.issue.key, 'en', { numeric: true }));
  for (const d of reads) addIssue(b, d, focus.pageId);
  if (overBudget()) incomplete = true;
  if (![...b.nodes.values()].some((n) => n.kind === 'source')) return { ok: false, error: 'not-found' };
  await addTitles(deps, [...b.nodes.values()]);
  return { ok: true, generatedAt: deps.now(), focus: { kind: 'source', pageId: focus.pageId }, nodes: [...b.nodes.values()], edges: [...b.edges.values()], truncated: b.truncated, incomplete };
}
