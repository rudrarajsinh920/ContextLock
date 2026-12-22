// Blast Radius: the issues that directly depend on one section of one Confluence page. Read-only.
//
// The order is fixed, as in graph.ts:
//   1. the page is checked as the invoking user; an unreadable or unknown page is 'not-found' before anything is read
//   2. the page index gives candidate issue ids for this section (NOT authorized, never returned or counted)
//   3. only issues a Jira search as the invoking user returns are read
//   4. everything is redacted by assumptionViews(), and every count, version and check time is built from the result
// So a reply about a readable page is the same whether hidden issues pin the section or nobody does, within the bounds
// below. It is a bounded preview, not an inventory: see `coverage`.
import { authorize, pool, READ_CONCURRENCY, SEARCH_CALL_CAP, TIME_BUDGET_MS, type DashboardDeps } from './dashboard';
import { issuesOnPage, MAX_RELATED_ISSUES, PAGE_LOOKUP_PAGES } from './graph';
import type { Assumption, AssumptionStatus, ChangeReason, ExcerptDiff, ResolutionKind } from './model';
import { assumptionViews, withVisibleFollowUps, type AssumptionView, type UnverifiableReason } from './service';
import { InvalidRecordError } from './validate';
import type { IssueSummary } from '../integration/ports';

const PAGE_ID = /^\d{1,20}$/;
const MAX_SECTION_KEY = 2000;
const MAX_OCCURRENCE = 1000;
/** Serialised reply size. Forge limits a response to 5 MB. Everything but evidence is measured first; evidence gets the rest. */
const MAX_REPLY_BYTES = 4_000_000;
/** What the resolver's { ok, value } wrapper adds to the view. */
const WRAPPER_BYTES = 16;
/**
 * The bounds on every reply. A constant: it must never depend on what is stored, or it would reveal hidden records.
 * A dependant beyond any of them is left out without a flag, so no result, empty or not, is a complete list.
 */
const COVERAGE = { kind: 'bounded-preview', pageIndexRows: PAGE_LOOKUP_PAGES * 100, issues: MAX_RELATED_ISSUES, searchCalls: SEARCH_CALL_CAP } as const;
/** An id no issue has. Searched when a section has no candidates, so a Jira failure cannot reveal that it has some. */
const NO_ISSUE = '0';

export interface BlastRequest {
  pageId: string;
  /** The anchor's scope: the whole page, or one heading section. */
  scope: 'page' | 'section';
  /** Heading path as stored on the anchor, compared exactly. '' for the whole page, never for a section. */
  sectionKey: string;
  /** Which section with that key: 1 for the first heading of that name. 1 for the whole page. */
  occurrence: number;
}

export interface BlastCount { assumptions: number; issues: number }

export interface BlastAssumption {
  id: string;
  text: string;
  /** 'historical': a person resolved it. It is never counted as active or as requiring review. */
  dependency: 'active' | 'historical';
  status: AssumptionStatus;
  /** Active and needs-revalidation, that is, ContextLock detected a change to the section. */
  requiresReview: boolean;
  pinnedVersion: number;
  /** Newest page version ContextLock has compared for this assumption. */
  observedVersion: number;
  /** Id of an entry in `evidence`. */
  evidence: string;
  resolution?: { kind: ResolutionKind; supersededBy?: string; at: string };
  unverifiableReason?: UnverifiableReason;
  followUpIssueKey?: string;
}

/** What supports a dependency. Identical evidence is listed once. */
export interface BlastEvidence {
  id: string;
  /** The pinned text, when there is no detected change (a change carries it inside its diff). */
  excerpt?: string;
  change?: { reason: ChangeReason; observedVersion: number; suggestion: boolean; diff?: ExcerptDiff };
  /** The reply was too large to carry this one; `truncated` is set. The issue panel still shows it. */
  omitted?: true;
}

export interface BlastRadiusView {
  ok: true;
  generatedAt: string;
  /** Version and check time come only from the assumptions listed below, so they are absent when there are none. */
  source: { pageId: string; scope: 'page' | 'section'; sectionKey: string; occurrence: number; pageTitle?: string; latestObservedVersion?: number; checkedAt?: string };
  /** Issue counts are distinct within each bucket; one issue can be in several, so buckets do not sum. */
  counts: { total: BlastCount; active: BlastCount; requiresReview: BlastCount; historical: BlastCount };
  coverage: typeof COVERAGE;
  issues: { key: string; summary: string; project: string; jiraStatus: string; assumptions: BlastAssumption[] }[];
  evidence: BlastEvidence[];
  truncated: boolean;
  incomplete: boolean;
}

export type BlastError = { ok: false; error: 'bad-request' | 'forbidden' | 'transient' | 'not-found' };

export function parseBlastRequest(input: { pageId?: unknown; scope?: unknown; sectionKey?: unknown; occurrence?: unknown }): BlastRequest | null {
  const { pageId, scope, sectionKey, occurrence } = input;
  if (typeof pageId !== 'string' || !PAGE_ID.test(pageId)) return null;
  if (typeof sectionKey !== 'string' || sectionKey.length > MAX_SECTION_KEY) return null;
  if (typeof occurrence !== 'number' || !Number.isSafeInteger(occurrence) || occurrence < 1 || occurrence > MAX_OCCURRENCE) return null;
  if (scope !== 'page' && scope !== 'section') return null;
  if (scope === 'page' ? sectionKey !== '' || occurrence !== 1 : sectionKey === '') return null;
  return { pageId, scope, sectionKey, occurrence };
}

const byText = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

function count(rows: readonly { issue: string; a: BlastAssumption }[], keep: (a: BlastAssumption) => boolean): BlastCount {
  const kept = rows.filter((r) => keep(r.a));
  return { assumptions: kept.length, issues: new Set(kept.map((r) => r.issue)).size };
}

/** What supports one dependency: the detected change if there is one, otherwise the pinned text. */
function evidenceOf(v: AssumptionView): Omit<BlastEvidence, 'id'> {
  if (!v.pending) return v.excerpt !== undefined ? { excerpt: v.excerpt } : {};
  const { reason, observedVersion, suggestion, diff } = v.pending;
  return { change: { reason, observedVersion, suggestion, ...(diff ? { diff } : {}) } };
}

export async function getBlastRadius(deps: DashboardDeps, req: BlastRequest): Promise<BlastRadiusView | BlastError> {
  const { pageId, scope, sectionKey, occurrence } = req;
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const overBudget = (): boolean => clock() - started > TIME_BUDGET_MS;

  const readable = await deps.permissions.readablePages([pageId]);
  if (!readable.has(pageId)) return { ok: false, error: 'not-found' };

  const onSection = (a: Assumption) => a.source.pageId === pageId && a.source.anchor.scope === scope && a.source.anchor.key === sectionKey && a.source.anchor.occurrence === occurrence;
  // Same flag rule as graph.ts: only facts the viewer may see set `truncated` or `incomplete`, so the bounded page
  // lookup never does.
  const candidates = await issuesOnPage(deps, pageId, overBudget, onSection);
  let incomplete = false;
  let allowed: IssueSummary[] = [];
  if (overBudget()) incomplete = true;
  else {
    const gate = await authorize(deps, candidates.ids.length ? candidates.ids : [NO_ISSUE], undefined);
    if (gate.error) return { ok: false, error: gate.error };
    if (gate.transient) incomplete = true;
    allowed = [...gate.found.values()].sort((x, y) => byText(x.key, y.key));
  }
  let truncated = allowed.length > MAX_RELATED_ISSUES;

  const reads = new Map<string, Assumption[]>();
  await pool(allowed.slice(0, MAX_RELATED_ISSUES), READ_CONCURRENCY, async (issue) => {
    if (overBudget()) { incomplete = true; return; }
    try {
      const matching = (await deps.store.assumptionsOf(issue.id)).filter(onSection);
      if (matching.length) reads.set(issue.id, matching);
    } catch (err) {
      if (!(err instanceof InvalidRecordError)) throw err;
      incomplete = true;
    }
  });

  // Read only when a visible assumption is on the section: the page's check time exists only for a pinned page.
  const checks = reads.size ? await deps.store.checkedAt([pageId]) : new Map<string, string>();
  const now = Date.parse(deps.now());

  const issues: BlastRadiusView['issues'] = [];
  // serialised content -> entry, so identical evidence is listed once
  const evidence = new Map<string, { id: string; content: Omit<BlastEvidence, 'id'> }>();
  const rows: { issue: string; a: BlastAssumption }[] = [];
  const evidenceId = (content: Omit<BlastEvidence, 'id'>): string => {
    const key = JSON.stringify(content);
    const entry = evidence.get(key) ?? { id: `e${evidence.size + 1}`, content };
    evidence.set(key, entry);
    return entry.id;
  };
  let latestObservedVersion: number | undefined;
  let checkedAt: string | undefined;
  for (const issue of allowed) {
    const stored = reads.get(issue.id);
    if (!stored) continue;
    const views = assumptionViews(stored, readable, checks, now).sort((x, y) => byText(x.id, y.id));
    await withVisibleFollowUps(deps, views);
    const assumptions = views.map((v): BlastAssumption => {
      latestObservedVersion = Math.max(latestObservedVersion ?? 0, v.lastObservedVersion!);
      if (v.sourceCheckedAt !== undefined) checkedAt = v.sourceCheckedAt;
      const dependency = v.resolution ? 'historical' : 'active';
      return {
        id: v.id, text: v.text, dependency, status: v.status, requiresReview: dependency === 'active' && v.status === 'needs-revalidation',
        pinnedVersion: v.pageVersion!, observedVersion: v.lastObservedVersion!, evidence: evidenceId(evidenceOf(v)),
        ...(v.resolution ? { resolution: v.resolution } : {}),
        ...(v.unverifiableReason ? { unverifiableReason: v.unverifiableReason } : {}),
        ...(v.followUpIssueKey ? { followUpIssueKey: v.followUpIssueKey } : {}),
      };
    });
    issues.push({ key: issue.key, summary: issue.summary, project: issue.project, jiraStatus: issue.jiraStatus, assumptions });
    rows.push(...assumptions.map((a) => ({ issue: issue.key, a })));
  }

  const titles = await deps.confluence?.getPageTitles([pageId], 'user').catch(() => new Map<string, string>());
  const pageTitle = titles?.get(pageId);
  if (overBudget()) incomplete = true;
  const view: BlastRadiusView = {
    ok: true,
    generatedAt: deps.now(),
    coverage: COVERAGE,
    source: {
      pageId, scope, sectionKey, occurrence,
      ...(pageTitle !== undefined ? { pageTitle } : {}),
      ...(latestObservedVersion !== undefined ? { latestObservedVersion } : {}),
      ...(checkedAt !== undefined ? { checkedAt } : {}),
    },
    counts: {
      total: count(rows, () => true),
      active: count(rows, (a) => a.dependency === 'active'),
      requiresReview: count(rows, (a) => a.requiresReview),
      historical: count(rows, (a) => a.dependency === 'historical'),
    },
    issues,
    evidence: [...evidence.values()].map(({ id }): BlastEvidence => ({ id, omitted: true })),
    truncated,
    incomplete,
  };
  // Give each entry its content while the whole reply stays under the limit. Counts and ids do not change.
  let bytes = WRAPPER_BYTES + Buffer.byteLength(JSON.stringify(view));
  view.evidence = [...evidence.values()].map(({ id, content }) => {
    const entry = { id, ...content };
    const extra = Buffer.byteLength(JSON.stringify(entry)) - Buffer.byteLength(JSON.stringify({ id, omitted: true }));
    if (bytes + extra > MAX_REPLY_BYTES) { view.truncated = true; return { id, omitted: true }; }
    bytes += extra;
    return entry;
  });
  return view;
}
