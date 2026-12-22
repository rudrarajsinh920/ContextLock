// Cross-issue read model for the ContextLock Home and Dashboard (the "path C" design from the M12.1 spikes).
//
// Authorization is the whole point of this file, so the order is fixed and nothing may be reordered:
//   1. scan   the installation-wide assumption index for issue ids (NOT authorized: never returned as is)
//   2. gate   the ids through a Jira JQL search made as the invoking user; only the issues Jira returns survive
//   3. read   each surviving issue's assumptions with one exact index query (bounded concurrency)
//   4. redact through the same assumptionViews()/auditViews() the issue panel uses
// Counts, rows, cursors and decisions are all built after step 2, so an issue the user cannot browse
// cannot influence anything the response says, including how many issues were hidden.
//
// Failure is always visible: a scan cut short, a search that failed for one batch or an unreadable stored
// record yields `incomplete` reasons, never silently smaller numbers.
import { createHash } from 'node:crypto';
import { InvalidRecordError } from './validate';
import { assumptionViews, auditViews, type AuditEventView } from './service';
import {
  compareUrgency, contractStatus, type Assumption, type AuditAction, type ContractStatus,
} from './model';
import type { ContractStore } from './store';
import type { ConfluencePort, IssueSummary, JiraSearchPort, PermissionPort } from '../integration/ports';

export interface DashboardDeps {
  store: ContractStore;
  permissions: PermissionPort;
  jira: JiraSearchPort;
  /** Optional: page titles for the graph, read as the viewer. Without it the graph shows section names only. */
  confluence?: Pick<ConfluencePort, 'getPageTitles'>;
  now(): string;
  /** Milliseconds, for the time budget only. Defaults to Date.now. */
  clock?: () => number;
}

// ---- limits ---------------------------------------------------------------------------------------------------
/** Assumption rows Home scans before it stops and says so. About 667 issues at three assumptions each. */
export const SCAN_CAP_ROWS = 2000;
/** kvs pages (100 rows) per Dashboard request. */
export const DASHBOARD_PAGES = 3;
/** Ids per JQL search. Matches the search page size, so one call is one page. */
export const JQL_CHUNK = 100;
/** JQL calls per request, including the splitting of a rejected batch. Past it the rest is reported as incomplete. */
export const SEARCH_CALL_CAP = 40;
export const READ_CONCURRENCY = 10;
export const SEARCH_CONCURRENCY = 4;
/** Issues whose audit trail Home reads for "recent decisions". More authorized issues than this makes the list a sample. */
export const DECISION_ISSUE_CAP = 40;
export const RECENT_DECISIONS = 10;
export const ATTENTION_LIMIT = 10;
/** Stop starting new reads after this long: the UI resolver is killed at 25 s. */
export const TIME_BUDGET_MS = 18_000;

// ---- models ---------------------------------------------------------------------------------------------------
export type Incomplete = 'scan-cap' | 'time-budget' | 'search-incomplete' | 'record-error' | 'decisions-sampled';

export const CONTRACT_STATUSES: readonly Exclude<ContractStatus, 'empty'>[] =
  ['needs-revalidation', 'source-deleted', 'unverifiable', 'invalidated', 'current', 'resolved'];
const isContractStatus = (v: unknown): v is Exclude<ContractStatus, 'empty'> => typeof v === 'string' && (CONTRACT_STATUSES as readonly string[]).includes(v);

export interface Filters {
  project?: string;
  contract?: Exclude<ContractStatus, 'empty'>[];
  /** Exact Jira status name, matched after authorization against issues the user can browse. */
  jiraStatus?: string;
  /** Only issues with a source whose last check is overdue. */
  stale?: true;
  /** One full issue key. Looked up directly instead of scanning, so it is complete rather than windowed. */
  key?: string;
}

/** Source freshness of an issue: any overdue check makes it stale; a source with no readable check makes it unknown. */
export type Freshness = 'fresh' | 'stale' | 'unknown';

/** One authorized issue. No page id, title, section or reason: nothing about a source is on a row. */
export interface IssueRow {
  issueId: string; key: string; summary: string; project: string; jiraStatus: string;
  contract: Exclude<ContractStatus, 'empty'>;
  /** Unresolved assumptions. */
  active: number;
  /** Unresolved assumptions that need review (the pinned source changed). */
  needsReview: number;
  /** Unresolved assumptions that are not current: changed, deleted, unverifiable or invalidated. */
  attention: number;
  freshness: Freshness;
  /** Oldest source check among unresolved assumptions whose source the viewer can read. */
  oldestCheck?: string;
}

export interface DecisionRow {
  id: string; at: string; accountId: string; action: AuditAction;
  issueKey: string; issueSummary: string;
  /** The assumption statement: Jira-side text shown to every issue viewer. */
  text?: string;
  /** Only when the viewer can read the assumption's current source. */
  reason?: string;
}

export type Counts = Record<Exclude<ContractStatus, 'empty'>, number>;

export interface HomeView {
  ok: true;
  generatedAt: string;
  /** True when every issue was scanned, authorized and read. */
  complete: boolean;
  incomplete: Incomplete[];
  /** Authorized issues examined. Never includes an issue the user cannot browse. */
  issues: number;
  counts: Counts;
  /** Issues with at least one unresolved assumption. */
  monitored: number;
  attention: IssueRow[];
  attentionTotal: number;
  decisions: DecisionRow[];
  /** Filter choices drawn from the authorized issues only, so a project or status the user cannot see is never offered. */
  facets: { projects: string[]; statuses: string[] };
}

export interface DashboardView {
  ok: true;
  rows: IssueRow[];
  incomplete: Incomplete[];
  /** More windows follow. Not a failure. An issue can appear in two windows: the caller keeps the first row per issueId. */
  nextCursor?: string;
}

export type DashboardError = { ok: false; error: 'bad-request' | 'forbidden' | 'transient' };

// ---- JQL ------------------------------------------------------------------------------------------------------
const ID = /^\d{1,20}$/;
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,9}-\d{1,9}$/;
// eslint-disable-next-line no-control-regex
const STATUS_NAME = /^[^\x00-\x1f\x7f]{1,80}$/;

/** JQL for one issue key. Validated first, so the key cannot carry JQL. */
export function buildKeyJql(key: string): string {
  if (!ISSUE_KEY.test(key)) throw new Error('invalid issue key');
  return `key = "${key}"`;
}

/** JQL from validated parts only: digit ids and one project key. Anything else throws before a request is sent. */
export function buildJql(ids: readonly string[], project?: string): string {
  if (!ids.length || ids.length > JQL_CHUNK || ids.some((i) => !ID.test(i))) throw new Error('invalid issue ids');
  if (project !== undefined && !PROJECT_KEY.test(project)) throw new Error('invalid project key');
  return `id in (${[...new Set(ids)].join(',')})${project === undefined ? '' : ` AND project = "${project}"`}`;
}

// ---- cursor ---------------------------------------------------------------------------------------------------
// The cursor wraps the kvs cursor and is bound to the account and the filters it was issued for. That keeps paging
// correct (a cursor cannot be replayed under other filters). It is plain base64url and carries NO cryptographic
// integrity: anyone can build one. What protects data is that every request, first page or later, is re-authorized
// through the JQL gate, so a forged cursor can only produce wrong paging or a bad-request error.
const hashFilters = (f: Filters) => createHash('sha256').update(JSON.stringify({
  p: f.project ?? null, c: [...(f.contract ?? [])].sort(), s: f.jiraStatus ?? null, t: f.stale ?? false, k: f.key ?? null,
})).digest('hex').slice(0, 16);
const KVS_CURSOR = /^[\x21-\x7e]{1,2000}$/;
export const MAX_CURSOR_LENGTH = 4000;

export function sealCursor(accountId: string, filters: Filters, kvsCursor: string): string {
  return Buffer.from(JSON.stringify({ v: 1, a: accountId, f: hashFilters(filters), k: kvsCursor })).toString('base64url');
}

export function openCursor(accountId: string, filters: Filters, cursor: string): string | null {
  if (cursor.length > MAX_CURSOR_LENGTH) return null;
  try {
    const c: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof c !== 'object' || c === null) return null;
    const { v, a, f, k } = c as Record<string, unknown>;
    return v === 1 && a === accountId && f === hashFilters(filters) && typeof k === 'string' && KVS_CURSOR.test(k) ? k : null;
  } catch {
    return null;
  }
}

// ---- helpers --------------------------------------------------------------------------------------------------
/** Runs fn over items with at most `limit` in flight. */
export async function pool<T>(items: readonly T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) await fn(items[i++]!); }));
}

/** `transient`: a Jira batch failed for a reason unrelated to who can see what, so authorized issues may be missing. */
interface Gate { found: Map<string, IssueSummary>; error?: 'forbidden' | 'transient'; incomplete: boolean; transient: boolean }

/**
 * Step 2: the authorization gate. Jira returns only issues the user may browse. A 400 usually means one id in the batch
 * does not exist or is not visible, so the batch is split until the bad id stands alone and is dropped. The dropped id
 * is never reported: "hidden" and "deleted" look the same.
 */
export async function authorize(deps: DashboardDeps, ids: readonly string[], project: string | undefined): Promise<Gate> {
  const found = new Map<string, IssueSummary>();
  const state = { calls: 0, ok: 0, incomplete: false, forbidden: false, transient: false };
  const run = async (batch: readonly string[]): Promise<void> => {
    if (state.forbidden) return;
    if (state.calls >= SEARCH_CALL_CAP) { state.incomplete = true; return; }
    state.calls++;
    const r = await deps.jira.searchIssues(buildJql(batch, project), 'user');
    if (r.kind === 'ok') {
      state.ok++;
      const asked = new Set(batch);
      for (const i of r.issues) if (asked.has(i.id)) found.set(i.id, i); // never trust an id Jira was not asked about
    } else if (r.kind === 'unavailable') state.forbidden = true;
    else if (r.kind === 'transient') { state.transient = true; state.incomplete = true; }
    else if (batch.length > 1) { const h = batch.length >> 1; await run(batch.slice(0, h)); await run(batch.slice(h)); }
  };
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += JQL_CHUNK) chunks.push(ids.slice(i, i + JQL_CHUNK));
  await pool(chunks, SEARCH_CONCURRENCY, run);
  if (state.forbidden) return { found: new Map(), error: 'forbidden', incomplete: true, transient: true };
  if (state.transient && state.ok === 0) return { found: new Map(), error: 'transient', incomplete: true, transient: true };
  return { found, incomplete: state.incomplete, transient: state.transient };
}

interface Evaluated { rows: IssueRow[]; incomplete: Set<Incomplete>; decisions: DecisionRow[] }

const DECISION_ACTIONS: readonly AuditAction[] = ['revalidated', 'invalidated', 'superseded', 'retired'];

/** Steps 2 to 4 for a set of issue ids from the scan. */
async function evaluate(deps: DashboardDeps, ids: readonly string[], filters: Filters, withDecisions: boolean): Promise<Evaluated | DashboardError> {
  if (!ids.length) return { rows: [], incomplete: new Set(), decisions: [] };
  const started = (deps.clock ?? Date.now)();
  const gate = await authorize(deps, ids, filters.project);
  if (gate.error) return { ok: false, error: gate.error };
  return readIssues(deps, [...gate.found.values()], gate.incomplete, withDecisions, started);
}

/** Step 2 for a single issue key: Jira answers only if the user can browse it. A rejected query is "no such issue". */
async function evaluateKey(deps: DashboardDeps, key: string): Promise<Evaluated | DashboardError> {
  const started = (deps.clock ?? Date.now)();
  const r = await deps.jira.searchIssues(buildKeyJql(key), 'user');
  if (r.kind === 'unavailable') return { ok: false, error: 'forbidden' };
  if (r.kind === 'transient') return { ok: false, error: 'transient' };
  return readIssues(deps, r.kind === 'ok' ? r.issues.slice(0, 1) : [], false, false, started);
}

/** Steps 3 and 4 for issues the gate already let through. */
async function readIssues(deps: DashboardDeps, allowed: IssueSummary[], searchIncomplete: boolean, withDecisions: boolean, started: number): Promise<Evaluated> {
  const clock = deps.clock ?? Date.now;
  const incomplete = new Set<Incomplete>();
  if (searchIncomplete) incomplete.add('search-incomplete');

  // Step 3. One exact query per authorized issue. A record that fails validation skips that issue and says so.
  const assumptions = new Map<string, Assumption[]>();
  await pool(allowed, READ_CONCURRENCY, async (issue) => {
    if (clock() - started > TIME_BUDGET_MS) { incomplete.add('time-budget'); return; }
    try {
      const all = await deps.store.assumptionsOf(issue.id);
      if (all.length) assumptions.set(issue.id, all);
    } catch (err) {
      if (!(err instanceof InvalidRecordError)) throw err;
      incomplete.add('record-error');
    }
  });

  // Step 4. Same redaction as the issue panel: one permission check per distinct page, as the invoking user.
  const pageIds = [...new Set([...assumptions.values()].flatMap((as) => as.map((a) => a.source.pageId)))];
  const readable = pageIds.length ? await deps.permissions.readablePages(pageIds) : new Set<string>();
  const checks = await deps.store.checkedAt(pageIds);
  const now = Date.parse(deps.now());

  const rows: IssueRow[] = [];
  for (const issue of allowed) {
    const as = assumptions.get(issue.id);
    if (!as) continue;
    const views = assumptionViews(as, readable, checks, now);
    const status = contractStatus(views);
    if (status === 'empty') continue;
    const open = views.filter((v) => !v.resolution);
    // Freshness uses only what the viewer may see: an unreadable source has no sourceCheckedAt and no 'check-overdue' reason.
    const stale = open.some((v) => v.unverifiableReason === 'check-overdue');
    const seen = open.map((v) => v.sourceCheckedAt).filter((c): c is string => c !== undefined).sort();
    rows.push({
      issueId: issue.id, key: issue.key, summary: issue.summary, project: issue.project, jiraStatus: issue.jiraStatus, contract: status,
      active: open.length, needsReview: open.filter((v) => v.status === 'needs-revalidation').length,
      attention: open.filter((v) => v.status !== 'current').length,
      freshness: stale ? 'stale' : seen.length < open.length ? 'unknown' : 'fresh',
      ...(seen[0] !== undefined ? { oldestCheck: seen[0] } : {}),
    });
  }

  const decisions: DecisionRow[] = [];
  if (withDecisions) {
    const sample = rows.slice(0, DECISION_ISSUE_CAP);
    if (rows.length > sample.length) incomplete.add('decisions-sampled');
    await pool(sample, READ_CONCURRENCY, async (row) => {
      if (clock() - started > TIME_BUDGET_MS) { incomplete.add('time-budget'); return; }
      try {
        const events: AuditEventView[] = auditViews(await deps.store.audit(row.issueId), assumptions.get(row.issueId)!, readable);
        for (const e of events) {
          if (e.actor.kind !== 'user' || !DECISION_ACTIONS.includes(e.action)) continue;
          decisions.push({
            id: e.id, at: e.at, accountId: e.actor.accountId, action: e.action, issueKey: row.key, issueSummary: row.summary,
            ...(e.assumptionText !== undefined ? { text: e.assumptionText } : {}), ...(e.reason !== undefined ? { reason: e.reason } : {}),
          });
        }
      } catch (err) {
        if (!(err instanceof InvalidRecordError)) throw err;
        incomplete.add('record-error');
      }
    });
    decisions.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  }
  return { rows, incomplete, decisions };
}

const byUrgency = compareUrgency;

/** Scans up to `maxPages` kvs pages from `start`. Ids only: the scan result is not authorized. */
async function scan(store: ContractStore, start: string | undefined, maxPages: number, maxRows: number): Promise<{ ids: Set<string>; next?: string; capped: boolean; skipped: boolean }> {
  const ids = new Set<string>();
  let skipped = false;
  let cursor = start; let rows = 0;
  for (let p = 0; p < maxPages; p++) {
    const page = await store.scanIssues(cursor);
    // A broken index row can carry any string. Only a digit id may reach a JQL query; the rest is skipped and reported.
    page.issueIds.forEach((i) => { if (ID.test(i)) ids.add(i); else skipped = true; });
    rows += page.rows;
    cursor = page.nextCursor;
    if (cursor === undefined) return { ids, capped: false, skipped };
    if (rows >= maxRows) return { ids, next: cursor, capped: true, skipped };
  }
  return { ids, next: cursor!, capped: false, skipped };
}

// ---- entry points ---------------------------------------------------------------------------------------------
/** Home: the whole scan (up to SCAN_CAP_ROWS), summarised. */
export async function getHome(deps: DashboardDeps): Promise<HomeView | DashboardError> {
  let s;
  try { s = await scan(deps.store, undefined, Math.ceil(SCAN_CAP_ROWS / 100), SCAN_CAP_ROWS); } catch (err) {
    if (err instanceof InvalidRecordError) return { ok: false, error: 'transient' };
    throw err;
  }
  const ev = await evaluate(deps, [...s.ids], {}, true);
  if ('error' in ev) return ev;
  if (s.next !== undefined) ev.incomplete.add('scan-cap');
  if (s.skipped) ev.incomplete.add('record-error');
  const counts = Object.fromEntries(CONTRACT_STATUSES.map((c) => [c, 0])) as Counts;
  for (const r of ev.rows) counts[r.contract]++;
  const needAttention = ev.rows.filter((r) => r.contract !== 'current' && r.contract !== 'resolved').sort(byUrgency);
  return {
    ok: true, generatedAt: deps.now(), complete: ev.incomplete.size === 0, incomplete: [...ev.incomplete].sort(),
    issues: ev.rows.length, counts, monitored: ev.rows.length - counts.resolved,
    attention: needAttention.slice(0, ATTENTION_LIMIT), attentionTotal: needAttention.length,
    decisions: ev.decisions.slice(0, RECENT_DECISIONS),
    facets: { projects: [...new Set(ev.rows.map((r) => r.project))].sort(), statuses: [...new Set(ev.rows.map((r) => r.jiraStatus).filter(Boolean))].sort() },
  };
}

/** Parses untrusted filter input. Returns null when anything is not an allowed value. */
export function parseFilters(input: { project?: unknown; contract?: unknown; jiraStatus?: unknown; stale?: unknown; key?: unknown }): Filters | null {
  const out: Filters = {};
  if (input.project !== undefined) {
    if (typeof input.project !== 'string' || !PROJECT_KEY.test(input.project)) return null;
    out.project = input.project;
  }
  if (input.contract !== undefined) {
    if (!Array.isArray(input.contract) || input.contract.length > CONTRACT_STATUSES.length || !input.contract.every(isContractStatus)) return null;
    out.contract = [...new Set(input.contract)];
  }
  if (input.jiraStatus !== undefined) {
    if (typeof input.jiraStatus !== 'string' || !STATUS_NAME.test(input.jiraStatus)) return null;
    out.jiraStatus = input.jiraStatus;
  }
  if (input.stale !== undefined) {
    if (input.stale !== true) return null;
    out.stale = true;
  }
  if (input.key !== undefined) {
    const k = typeof input.key === 'string' ? input.key.trim().toUpperCase() : '';
    if (!ISSUE_KEY.test(k)) return null;
    out.key = k;
  }
  return out;
}

/** Filters applied after authorization, to rows the user may see. Project is already in the JQL for the scan path. */
const matches = (r: IssueRow, f: Filters): boolean =>
  (!f.contract?.length || f.contract.includes(r.contract)) && (f.project === undefined || r.project === f.project) &&
  (f.jiraStatus === undefined || r.jiraStatus === f.jiraStatus) && (!f.stale || r.freshness === 'stale');

/** Dashboard: one window of the scan per request, so the cost of a request stays bounded. */
export async function getDashboard(deps: DashboardDeps, req: { accountId: string; filters: Filters; cursor?: string }): Promise<DashboardView | DashboardError> {
  if (req.filters.key !== undefined) {
    // A key lookup is complete by itself: it never pages, so a cursor with it can only be forged.
    if (req.cursor !== undefined) return { ok: false, error: 'bad-request' };
    const ev = await evaluateKey(deps, req.filters.key);
    if ('error' in ev) return ev;
    return { ok: true, rows: ev.rows.filter((r) => matches(r, req.filters)), incomplete: [...ev.incomplete].sort() };
  }
  let start: string | undefined;
  if (req.cursor !== undefined) {
    const k = openCursor(req.accountId, req.filters, req.cursor);
    if (k === null) return { ok: false, error: 'bad-request' };
    start = k;
  }
  let s;
  try { s = await scan(deps.store, start, DASHBOARD_PAGES, Number.POSITIVE_INFINITY); } catch (err) {
    // A kvs cursor the store refuses is a forged or stale cursor. Anything else is not the caller's fault.
    if (start !== undefined) return { ok: false, error: 'bad-request' };
    if (err instanceof InvalidRecordError) return { ok: false, error: 'transient' };
    throw err;
  }
  const ev = await evaluate(deps, [...s.ids], req.filters, false);
  if ('error' in ev) return ev;
  if (s.skipped) ev.incomplete.add('record-error');
  const rows = ev.rows.filter((r) => matches(r, req.filters)).sort(byUrgency);
  return { ok: true, rows, incomplete: [...ev.incomplete].sort(), ...(s.next !== undefined ? { nextCursor: sealCursor(req.accountId, req.filters, s.next) } : {}) };
}
