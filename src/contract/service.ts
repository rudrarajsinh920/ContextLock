// Orchestration: permissions -> page fetch -> pure lifecycle -> atomic commit.
// Every dependency is injected through the integration ports, so this file has no Forge imports.
// The Forge handlers (issue panel resolver, Confluence trigger, Rovo action) will be thin wrappers.
import { capture, capturePage, sections, type Anchor } from '../anchoring/anchor';
import { addAssumption, applyObservation, emptySnapshot, evidenceIdOf, reanchor, resolve, revalidate, type Observation } from './lifecycle';
import {
  contractStatus, DISCLAIMER, STALE_AFTER_HOURS,
  type Actor, type Assumption, type AuditEvent, type AssumptionStatus, type AuditAction, type ChangeReason, type ContractStatus, type ExcerptDiff, type ResolutionKind, type SourceAnchor,
} from './model';
import type { ContractStore } from './store';
import { parsePageEvent } from '../integration/confluence';
import type { ConfluencePort, JiraPort, PageFetch, PermissionPort } from '../integration/ports';

export interface Deps {
  store: ContractStore;
  confluence: ConfluencePort;
  permissions: PermissionPort;
  jira: JiraPort;
  now(): string;
  newId(): string;
}

type Fail<E extends string> = { ok: false; error: E };
type Ok<T> = { ok: true; value: T };

/** A system commit that loses a race is reloaded and reapplied at most this many times. */
const MAX_ATTEMPTS = 3;

/** Fetches and captures a section as the user, so nobody can anchor a page they cannot read. */
async function captureSource(
  deps: Deps, pageId: string, sectionKey?: string, occurrence = 1,
): Promise<Ok<SourceAnchor> | Fail<'source-unavailable' | 'source-transient' | 'section-not-found'>> {
  const page = await deps.confluence.getPage(pageId, 'user');
  if (page.kind === 'transient') return { ok: false, error: 'source-transient' };
  if (page.kind === 'unavailable' || page.status !== 'current') return { ok: false, error: 'source-unavailable' };
  let anchor: Anchor;
  try {
    anchor = sectionKey === undefined ? capturePage(page.body) : capture(page.body, sectionKey, occurrence);
  } catch {
    return { ok: false, error: 'section-not-found' };
  }
  return { ok: true, value: { kind: 'confluence-page', pageId, pageVersion: page.version, anchor } };
}

export async function captureAssumption(deps: Deps, input: {
  issueId: string; accountId: string; expectedRev: number; text: string; pageId: string; sectionKey?: string; occurrence?: number;
}) {
  if (!(await deps.permissions.canEditIssue(input.issueId))) return { ok: false, error: 'forbidden' } as const;
  const source = await captureSource(deps, input.pageId, input.sectionKey, input.occurrence);
  if (!source.ok) return source;
  const snap = (await deps.store.get(input.issueId)) ?? emptySnapshot(input.issueId, deps.now());
  const r = addAssumption(snap, {
    id: deps.newId(), text: input.text, source: source.value, actor: { kind: 'user', accountId: input.accountId }, expectedRev: input.expectedRev,
  }, deps.now());
  if (!r.ok) return r;
  if ((await deps.store.commit(r.value)) === 'stale-revision') return { ok: false, error: 'stale-revision' } as const;
  await refreshPage(deps, input.pageId);
  return { ok: true, value: { rev: r.value.contract.rev } } as const;
}

export async function revalidateAssumption(deps: Deps, input: {
  issueId: string; accountId: string; assumptionId: string; decision: 'still-valid' | 'invalidated'; reason: string; followUpIssueKey?: string; expectedRev: number;
  /** Required for still-valid: the evidenceId of the pending change the user was shown. */
  evidenceId?: string;
}) {
  if (!(await deps.permissions.canEditIssue(input.issueId))) return { ok: false, error: 'forbidden' } as const;
  const snap = await deps.store.get(input.issueId);
  if (!snap) return { ok: false, error: 'not-found' } as const;
  // Confirming "still valid" is a claim about the source: the user must be able to read it.
  const pageId = snap.assumptions.find((a) => a.id === input.assumptionId)?.source.pageId;
  if (input.decision === 'still-valid' && pageId !== undefined && !(await deps.permissions.readablePages([pageId])).has(pageId)) {
    return { ok: false, error: 'forbidden-source' } as const;
  }
  const r = revalidate(snap, { ...input, actor: { kind: 'user', accountId: input.accountId } }, deps.now());
  if (!r.ok) return r;
  // A user save is never retried: the user reloads and sees what changed in between.
  if ((await deps.store.commit(r.value)) === 'stale-revision') return { ok: false, error: 'stale-revision' } as const;
  return { ok: true, value: { rev: r.value.contract.rev } } as const;
}

/**
 * Closes out an invalidated assumption (superseded or retired). Needs edit permission on the issue and
 * nothing else: it reads and reveals nothing from the source page, so no Confluence call is made. The
 * issue comes from the Forge context and every id is looked up only inside that issue's own contract.
 * Only a user can resolve: the scheduler and the Rovo action have no path here. Never retried.
 */
export async function resolveAssumption(deps: Deps, input: {
  issueId: string; accountId: string; assumptionId: string; kind: ResolutionKind; supersededBy?: string; reason: string; expectedRev: number;
}) {
  if (!(await deps.permissions.canEditIssue(input.issueId))) return { ok: false, error: 'forbidden' } as const;
  const snap = await deps.store.get(input.issueId);
  if (!snap) return { ok: false, error: 'not-found' } as const;
  const r = resolve(snap, { ...input, actor: { kind: 'user', accountId: input.accountId } }, deps.now());
  if (!r.ok) return r;
  if ((await deps.store.commit(r.value)) === 'stale-revision') return { ok: false, error: 'stale-revision' } as const;
  return { ok: true, value: { rev: r.value.contract.rev } } as const;
}

export async function reanchorAssumption(deps: Deps, input: {
  issueId: string; accountId: string; assumptionId: string; pageId: string; sectionKey?: string; occurrence?: number; reason: string; expectedRev: number;
}) {
  if (!(await deps.permissions.canEditIssue(input.issueId))) return { ok: false, error: 'forbidden' } as const;
  const source = await captureSource(deps, input.pageId, input.sectionKey, input.occurrence);
  if (!source.ok) return source;
  const snap = await deps.store.get(input.issueId);
  if (!snap) return { ok: false, error: 'not-found' } as const;
  // Re-anchoring replaces a claim about the current source, so it needs read access to that source too;
  // otherwise it would be a way around the still-valid read gate.
  const oldPageId = snap.assumptions.find((a) => a.id === input.assumptionId)?.source.pageId;
  if (oldPageId !== undefined && !(await deps.permissions.readablePages([oldPageId])).has(oldPageId)) {
    return { ok: false, error: 'forbidden-source' } as const;
  }
  const r = reanchor(snap, { ...input, source: source.value, actor: { kind: 'user', accountId: input.accountId } }, deps.now());
  if (!r.ok) return r;
  if ((await deps.store.commit(r.value)) === 'stale-revision') return { ok: false, error: 'stale-revision' } as const;
  await refreshPage(deps, input.pageId);
  return { ok: true, value: { rev: r.value.contract.rev } } as const;
}

/**
 * After a pin, re-checks the whole page as the app, so the new assumption starts fresh only if every
 * contract on the page took the result in. Marking the page directly would also refresh other issues
 * whose checks are failing. A failure here must not fail a save that already landed.
 */
async function refreshPage(deps: Deps, pageId: string): Promise<void> {
  try {
    await observePage(deps, pageId);
  } catch (err) {
    console.error('contextlock refresh after save failed:', err instanceof Error ? err.name : typeof err);
  }
}

export interface ObserveResult {
  committed: string[];
  /** Nothing to write: no change, a duplicate or an out-of-order event. */
  unchanged: string[];
  /** Transient fetch error or retries exhausted. The Forge trigger returns an InvocationError (max 4 retries); the daily reconcile also covers it. */
  retry: string[];
  /** A stored record failed validation. Needs investigation; never reported as unchanged. */
  failed: string[];
}

/** Re-checks every contract anchored to one page. Used by Confluence events and the daily reconcile. */
export async function observePage(deps: Deps, pageId: string): Promise<ObserveResult> {
  const result: ObserveResult = { committed: [], unchanged: [], retry: [], failed: [] };
  const issues = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await deps.store.issuesForPage(pageId, cursor);
    page.issueIds.forEach((id) => issues.add(id));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  if (!issues.size) return result;

  // One fetch as the app (read-only) for all contracts on the page.
  const fetched: PageFetch = await deps.confluence.getPage(pageId, 'app');
  if (fetched.kind === 'transient') return { ...result, retry: [...issues] };
  const obs: Observation = fetched.kind === 'unavailable'
    ? { kind: 'unavailable', pageId }
    : { kind: 'page', pageId, version: fetched.version, status: fetched.status, body: fetched.body };

  for (const issueId of issues) {
    let outcome: keyof ObserveResult = 'retry';
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const snap = await deps.store.get(issueId);
        const change = snap && applyObservation(snap, obs, deps.now());
        if (!change) { outcome = 'unchanged'; break; }
        if ((await deps.store.commit(change)) === 'committed') { outcome = 'committed'; break; }
      }
    } catch (err) {
      // A corrupt record needs investigation; any other storage error is retried by the next event or run.
      outcome = err instanceof Error && err.name === 'InvalidRecordError' ? 'failed' : 'retry';
    }
    result[outcome].push(issueId);
  }
  // A check counts only when the page was read and every contract on it took the result in. A commit
  // that keeps failing, or a 403/404, must not keep a stale "current" fresh.
  if (fetched.kind === 'page' && !result.retry.length && !result.failed.length) await deps.store.markChecked(pageId, deps.now());
  return result;
}

export async function handlePageEvent(deps: Deps, payload: unknown): Promise<ObserveResult> {
  const event = parsePageEvent(payload);
  if (!event) return { committed: [], unchanged: [], retry: [], failed: [] };
  return observePage(deps, event.pageId);
}

/**
 * A "current" assumption whose source has not been checked successfully for this long is shown as
 * unverifiable. Three missed hourly reconciles, plus slack for event retries and run time.
 */
export const STALE_AFTER_MS = STALE_AFTER_HOURS * 60 * 60 * 1000;
/** A check time this far in the future (clock skew between hosts) is still trusted; beyond it, overdue. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Why an assumption is unverifiable. 'source-unavailable': the app got a definite 403/404.
 * 'check-overdue': no successful check within STALE_AFTER_MS (for example persistent 5xx).
 * 'no-access': the viewer cannot read the source, so its state is withheld (even "current": a later
 * flip would reveal that the restricted page changed).
 */
export type UnverifiableReason = 'source-unavailable' | 'check-overdue' | 'no-access';

export interface AssumptionView {
  id: string;
  text: string;
  status: AssumptionStatus;
  /** Omitted when redacted. */
  pageId?: string;
  /** Omitted when redacted: version numbers reveal edit activity on a page the viewer cannot read. */
  pageVersion?: number;
  lastObservedVersion?: number;
  /** Confluence content and metadata the viewer cannot read are removed. */
  redacted: boolean;
  sectionKey?: string;
  /** Which section with that key (1 for the first heading of that name). Omitted when redacted. */
  sectionOccurrence?: number;
  excerpt?: string;
  /** evidenceId identifies exactly this pending evidence; a still-valid decision must send it back. Present only when the source is readable. */
  pending?: { reason: ChangeReason; observedVersion: number; suggestion: boolean; diff?: ExcerptDiff; evidenceId?: string };
  followUpIssueKey?: string;
  /** Present when a human resolved this invalidated assumption. Jira-side data, so it is kept even when the source is redacted. */
  resolution?: { kind: ResolutionKind; supersededBy?: string; at: string };
  /** Present exactly when status is unverifiable. */
  unverifiableReason?: UnverifiableReason;
  /** Last successful read of the source fully applied to every contract on it. Omitted when redacted or never checked. */
  sourceCheckedAt?: string;
  /** Confluence page title, read as the viewer. Panel only (getPanelView); omitted when redacted or unavailable. */
  pageTitle?: string;
}

export interface StatusView {
  issueId: string;
  issueKey: string;
  rev: number;
  status: ContractStatus;
  disclaimer: string;
  assumptions: AssumptionView[];
}

/**
 * Read model for the issue panel and the Rovo action. Takes an issue key or id. Gated per issue
 * (Jira GET as the user) and per page; a missing and a hidden issue give the same answer.
 */
export async function getStatus(deps: Deps, issueKeyOrId: string): Promise<Ok<StatusView> | Fail<'forbidden' | 'transient'>> {
  const issue = await deps.jira.getIssue(issueKeyOrId, 'user');
  if (issue.kind === 'transient') return { ok: false, error: 'transient' };
  if (issue.kind === 'unavailable') return { ok: false, error: 'forbidden' };
  const { id: issueId, key: issueKey } = issue;
  const snap = await deps.store.get(issueId);
  if (!snap) return { ok: true, value: { issueId, issueKey, rev: 0, status: 'empty', disclaimer: DISCLAIMER, assumptions: [] } };
  const pageIds = [...new Set(snap.assumptions.map((a) => a.source.pageId))];
  const readable = await deps.permissions.readablePages(pageIds);
  const checks = await deps.store.checkedAt(pageIds);
  const now = Date.parse(deps.now());
  const assumptions = assumptionViews(snap.assumptions, readable, checks, now);
  await withVisibleFollowUps(deps, assumptions);
  return { ok: true, value: { issueId, issueKey, rev: snap.contract.rev, status: contractStatus(assumptions), disclaimer: DISCLAIMER, assumptions } };
}

/**
 * A follow-up key is free text a person typed when invalidating. It is shown only when Jira says this caller can browse that
 * issue (GET as the user, the same check the issue panel uses). A hidden, missing or unreachable issue gives no key, so a
 * failed check never guesses. Runs after assumptionViews() and mutates the views it is given.
 */
export async function withVisibleFollowUps(deps: Pick<Deps, 'jira'>, views: readonly AssumptionView[]): Promise<void> {
  const keys = [...new Set(views.flatMap((v) => (v.followUpIssueKey ? [v.followUpIssueKey] : [])))];
  if (!keys.length) return;
  const visible = new Set<string>();
  await Promise.all(keys.map(async (k) => { if ((await deps.jira.getIssue(k, 'user')).kind === 'issue') visible.add(k); }));
  for (const v of views) if (v.followUpIssueKey && !visible.has(v.followUpIssueKey)) delete v.followUpIssueKey;
}

/**
 * The one place a stored assumption becomes what a viewer may see. The issue panel, the Rovo action and the
 * Home/Dashboard all go through it, so redaction and the overdue rule cannot drift apart.
 */
export function assumptionViews(
  stored: readonly Assumption[], readable: ReadonlySet<string>, checks: ReadonlyMap<string, string>, now: number,
): AssumptionView[] {
  return stored.map((a): AssumptionView => {
    const canRead = readable.has(a.source.pageId);
    const checkedAt = checks.get(a.source.pageId);
    // Only the read model degrades: the stored status stays, so a later successful check restores it.
    const age = checkedAt === undefined ? NaN : now - Date.parse(checkedAt);
    const overdue = a.status === 'current' && !(age >= -MAX_CLOCK_SKEW_MS && age <= STALE_AFTER_MS);
    // The assumption text is Jira-side, user-authored content and stays visible to issue viewers.
    // For an unreadable page only "unverifiable" (or a human "invalidated") remains: current, trashed and
    // changed are not revealed, so the state cannot show when a restricted page was edited.
    const status = overdue || (!canRead && a.status !== 'invalidated') ? 'unverifiable' : a.status;
    const view: AssumptionView = { id: a.id, text: a.text, status, redacted: !canRead };
    if (status === 'unverifiable') view.unverifiableReason = !canRead ? 'no-access' : overdue ? 'check-overdue' : 'source-unavailable';
    if (a.followUpIssueKey) view.followUpIssueKey = a.followUpIssueKey;
    if (a.resolution) view.resolution = { kind: a.resolution.kind, ...(a.resolution.supersededBy !== undefined ? { supersededBy: a.resolution.supersededBy } : {}), at: a.resolution.at };
    if (canRead) {
      if (checkedAt !== undefined) view.sourceCheckedAt = checkedAt;
      view.pageId = a.source.pageId;
      view.pageVersion = a.source.pageVersion;
      view.lastObservedVersion = a.lastObservedVersion;
      view.sectionKey = a.source.anchor.key;
      view.sectionOccurrence = a.source.anchor.occurrence;
      view.excerpt = a.source.anchor.excerpt;
      if (a.pending) {
        const evidenceId = evidenceIdOf(a);
        view.pending = { reason: a.pending.reason, observedVersion: a.pending.observedVersion, suggestion: a.pending.candidate?.suggestion ?? false, diff: a.pending.diff, ...(evidenceId !== undefined ? { evidenceId } : {}) };
      }
    }
    return view;
  });
}

/**
 * getStatus plus page titles, for the issue panel only (the Rovo action stays on getStatus and gets no
 * titles). Titles are fetched as the viewer and only for sources getStatus already found readable;
 * a failed lookup leaves them out and never fails the panel.
 */
export async function getPanelView(deps: Deps, issueKeyOrId: string): Promise<Ok<StatusView> | Fail<'forbidden' | 'transient'>> {
  const r = await getStatus(deps, issueKeyOrId);
  if (!r.ok) return r;
  const ids = [...new Set(r.value.assumptions.filter((a) => !a.redacted && a.pageId !== undefined).map((a) => a.pageId!))];
  if (!ids.length) return r;
  const titles = await deps.confluence.getPageTitles(ids, 'user').catch(() => new Map<string, string>());
  for (const a of r.value.assumptions) {
    const title = !a.redacted && a.pageId !== undefined ? titles.get(a.pageId) : undefined;
    if (title !== undefined) a.pageTitle = title;
  }
  return r;
}

const PAGE_ID = /^\d{1,20}$/;

/** Accepts a numeric page id, a Confluence page URL (/pages/{id}/...) or a URL with ?pageId={id}. Only the id is used. */
export function parsePageRef(ref: string): string | null {
  const r = ref.trim();
  const id = PAGE_ID.test(r) ? r : (/\/pages\/(\d+)(?:[/?#]|$)/.exec(r)?.[1] ?? /[?&]pageId=(\d+)(?:&|#|$)/.exec(r)?.[1]);
  return id !== undefined && PAGE_ID.test(id) ? id : null;
}

/** shortcut: the picker lists the first 200 sections, enough for real pages; page through them if users hit it. */
const MAX_LISTED_SECTIONS = 200;

/** Source picker: the sections of a page, fetched as the user so nobody can browse pages they cannot read. */
export async function listSections(deps: Deps, input: { issueId: string; pageRef: string }): Promise<
  Ok<{ pageId: string; title: string; version: number; sections: { key: string; occurrence: number; title: string }[] }>
  | Fail<'forbidden' | 'bad-page-reference' | 'source-unavailable' | 'source-transient'>
> {
  if (!(await deps.permissions.canEditIssue(input.issueId))) return { ok: false, error: 'forbidden' };
  const pageId = parsePageRef(input.pageRef);
  if (!pageId) return { ok: false, error: 'bad-page-reference' };
  const page = await deps.confluence.getPage(pageId, 'user');
  if (page.kind === 'transient') return { ok: false, error: 'source-transient' };
  if (page.kind === 'unavailable' || page.status !== 'current') return { ok: false, error: 'source-unavailable' };
  const list = sections(page.body).slice(0, MAX_LISTED_SECTIONS).map(({ key, occurrence, title }) => ({ key, occurrence, title }));
  return { ok: true, value: { pageId, title: page.title, version: page.version, sections: list } };
}

export interface AuditEventView {
  id: string;
  at: string;
  actor: Actor;
  action: AuditAction;
  assumptionId: string;
  /** The assumption statement: Jira-side text shown to every issue viewer, as in the panel. Omitted only if it is no longer on the contract. */
  assumptionText?: string;
  /** For a 'superseded' event: the replacement's statement (Jira-side text, like assumptionText). */
  relatedText?: string;
  /** Versions and reasons describe the source page; they are removed when the viewer cannot read it. */
  redacted: boolean;
  fromVersion?: number;
  toVersion?: number;
  reason?: string;
}

/**
 * Audit events as one viewer may see them, newest first. Shared by the issue panel history and the Home page's recent
 * decisions, so the redaction rules below exist once. `all` is the issue's events oldest first (store.audit order).
 * Section hashes are never returned. Reasons and versions describe the source page, so they are shown only when the
 * viewer can read the assumption's current source and the event is newer than its latest re-anchor.
 */
export function auditViews(all: readonly AuditEvent[], assumptions: readonly Assumption[], readable: ReadonlySet<string>): AuditEventView[] {
  const pageOf = new Map(assumptions.map((a) => [a.id, a.source.pageId]));
  const textOf = new Map(assumptions.map((a) => [a.id, a.text]));
  // Events up to an assumption's latest re-anchor concern an earlier page, which the viewer may not be
  // able to read; events store no page id, so they are redacted for everyone.
  const reanchoredAt = new Map<string, number>();
  for (const e of all) if (e.action === 're-anchored') reanchoredAt.set(e.assumptionId, Math.max(e.rev, reanchoredAt.get(e.assumptionId) ?? 0));
  return [...all].reverse().flatMap((e): AuditEventView[] => {
    const pageId = pageOf.get(e.assumptionId);
    const canRead = pageId !== undefined && readable.has(pageId) && e.rev > (reanchoredAt.get(e.assumptionId) ?? 0);
    // System observations of a source the viewer cannot read are dropped: their action and time would
    // reveal when a restricted page was edited, deleted or restricted.
    // A confirmation exists only after a detected change, so it too would reveal an edit.
    if (!canRead && (e.actor.kind === 'system' || e.action === 'revalidated')) return [];
    const view: AuditEventView = { id: e.id, at: e.at, actor: e.actor, action: e.action, assumptionId: e.assumptionId, redacted: !canRead };
    const text = textOf.get(e.assumptionId);
    if (text !== undefined) view.assumptionText = text;
    const related = e.relatedAssumptionId === undefined ? undefined : textOf.get(e.relatedAssumptionId);
    if (related !== undefined) view.relatedText = related;
    if (canRead) {
      // A re-anchor's "from" version belongs to the previous page, which may be a different one.
      if (e.fromVersion !== undefined) view.fromVersion = e.fromVersion;
      if (e.toVersion !== undefined) view.toVersion = e.toVersion;
      if (e.reason !== undefined) view.reason = e.reason;
    }
    return [view];
  });
}

/**
 * Audit history for the issue panel, newest first. Gated like getStatus. Section hashes are never
 * returned: a hash of short section text is a confirmation oracle. Reasons are free text and may
 * quote the page, so they are shown only to viewers who can read the assumption's current source.
 */
export async function getAuditView(deps: Deps, issueKeyOrId: string): Promise<Ok<{ issueId: string; events: AuditEventView[] }> | Fail<'forbidden' | 'transient'>> {
  const issue = await deps.jira.getIssue(issueKeyOrId, 'user');
  if (issue.kind === 'transient') return { ok: false, error: 'transient' };
  if (issue.kind === 'unavailable') return { ok: false, error: 'forbidden' };
  const snap = await deps.store.get(issue.id);
  if (!snap) return { ok: true, value: { issueId: issue.id, events: [] } };
  const readable = await deps.permissions.readablePages([...new Set(snap.assumptions.map((a) => a.source.pageId))]);
  const events = auditViews(await deps.store.audit(issue.id), snap.assumptions, readable);
  return { ok: true, value: { issueId: issue.id, events } };
}

/**
 * Scheduled reconciliation: re-checks every anchored page. This is the path that guarantees
 * detection; Confluence events only make it faster. Unavailable pages become unverifiable.
 * shortcut: one invocation walks every page sequentially; split into async-event batches when an
 * installation anchors more pages than fit in the function timeout.
 */
export async function reconcile(deps: Deps): Promise<ObserveResult & { pages: number }> {
  const pages = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await deps.store.anchoredPages(cursor);
    page.pageIds.forEach((id) => pages.add(id));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  const total: ObserveResult = { committed: [], unchanged: [], retry: [], failed: [] };
  for (const pageId of pages) {
    let r: ObserveResult;
    try {
      r = await observePage(deps, pageId);
    } catch {
      // The issue lookup for this page failed. Keep checking the other pages; this one is retried next run.
      r = { committed: [], unchanged: [], retry: [`page:${pageId}`], failed: [] };
    }
    for (const k of Object.keys(total) as (keyof ObserveResult)[]) total[k].push(...r[k]);
  }
  return { pages: pages.size, ...total };
}
