// Presentation logic for the ContextLock Home page: labels, metric order, wording for incomplete scans and errors.
// Pure and tested; home.tsx only renders these values. The numbers themselves come from the backend, already authorized.
import type { Counts, HomeView, Incomplete, IssueRow } from '../contract/dashboard';
import { compareUrgency, type AuditAction, type ContractStatus } from '../contract/model';
import { ACTION_TEXT, relativeTime, STATUS, type LozengeAppearance } from './view-model';

export const PRODUCT_TEXT = 'ContextLock pins the Confluence sections your Jira work depends on, and tells you when one of them changes, so no one builds on a requirement that has moved.';

export type StatusFilter = Exclude<ContractStatus, 'empty'>;
/** `filter` is the Dashboard status the tile opens. Monitored has none: it spans several statuses. */
export interface Metric { id: string; label: string; value: number; appearance: LozengeAppearance; hint: string; filter?: StatusFilter }

/**
 * The seven numbers shared by Home and Dashboard, one per contract status so each opens exactly one Dashboard filter.
 * Resolved-only issues are closed out and not watched, so they sit apart from the monitored ones.
 */
export function metrics(h: Pick<HomeView, 'counts' | 'monitored'>): Metric[] {
  const c: Counts = h.counts;
  return [
    { id: 'monitored', label: 'Monitored issues', value: h.monitored, appearance: 'neutral', hint: 'Issues with at least one unresolved assumption.' },
    { id: 'current', label: 'Current', value: c.current, appearance: 'success', hint: STATUS.current.summary, filter: 'current' },
    { id: 'needs-review', label: 'Needs review', value: c['needs-revalidation'], appearance: 'warning', hint: 'A pinned source changed since it was last confirmed.', filter: 'needs-revalidation' },
    { id: 'invalidated', label: 'Invalidated', value: c.invalidated, appearance: 'danger', hint: 'A person marked an assumption as no longer true.', filter: 'invalidated' },
    { id: 'unverifiable', label: 'Unverifiable', value: c.unverifiable, appearance: 'warning', hint: 'ContextLock cannot check a source, or the last check is overdue. Includes sources you cannot read.', filter: 'unverifiable' },
    { id: 'source-deleted', label: 'Source deleted', value: c['source-deleted'], appearance: 'danger', hint: 'A pinned Confluence section or page was deleted.', filter: 'source-deleted' },
    { id: 'resolved', label: 'Resolved only', value: c.resolved, appearance: 'neutral', hint: STATUS.resolved.summary, filter: 'resolved' },
  ];
}

/**
 * Whole-number context health: the share of monitored issues whose context is current. Null with nothing monitored.
 * Rounding never lies about the ends: anything short of all current is at most 99, anything above none is at least 1.
 */
export function healthPercent(current: number, monitored: number): number | null {
  if (!(monitored > 0)) return null;
  const raw = Math.round((current / monitored) * 100);
  if (current >= monitored) return 100;
  return current <= 0 ? 0 : Math.min(99, Math.max(1, raw));
}

export const INCOMPLETE_TEXT: Record<Incomplete, string> = {
  'scan-cap': 'ContextLock read the first part of its records and stopped. Numbers below cover only what was read.',
  'time-budget': 'The scan ran out of time before every issue was read. Numbers below cover only what was read.',
  'search-incomplete': 'Jira did not answer for every batch of issues, so some issues are missing from these numbers.',
  'record-error': 'One or more stored records could not be read and were skipped.',
  'decisions-sampled': 'Recent decisions come from a sample of the issues, not all of them.',
};

/** One sentence per reason, in a fixed order, so the banner does not shuffle between reloads. */
export function incompleteLines(reasons: readonly Incomplete[]): string[] {
  return (Object.keys(INCOMPLETE_TEXT) as Incomplete[]).filter((r) => reasons.includes(r)).map((r) => INCOMPLETE_TEXT[r]);
}

export const HOME_ERROR: Record<string, { title: string; text: string }> = {
  forbidden: { title: 'Jira search is not available to you', text: 'ContextLock searches Jira as you, and Jira refused. Ask a Jira administrator whether you can use search.' },
  transient: { title: 'Jira did not respond', text: 'Try again in a moment. No numbers are shown rather than wrong ones.' },
  'bad-request': { title: 'This view is out of date', text: 'Reload the page.' },
};
export const homeError = (code: string) => HOME_ERROR[code] ?? { title: 'Something went wrong', text: 'Reload the page and try again.' };

export const issueHref = (key: string): string | null => (/^[A-Z][A-Z0-9_]*-\d+$/.test(key) ? `/browse/${key}` : null);

export const rowDetail = (r: Pick<IssueRow, 'active' | 'needsReview'>): string => {
  const parts = [`${r.active} active ${r.active === 1 ? 'assumption' : 'assumptions'}`];
  if (r.needsReview > 0) parts.push(`${r.needsReview} to review`);
  return parts.join(' · ');
};

const DECISION_LABEL: Partial<Record<AuditAction, string>> = { ...ACTION_TEXT };
export const decisionLabel = (a: AuditAction): string => DECISION_LABEL[a] ?? a;

export const FILTER_OPTIONS: { label: string; value: '' | Exclude<ContractStatus, 'empty'> }[] = [
  { label: 'All statuses', value: '' },
  { label: 'Needs review', value: 'needs-revalidation' },
  { label: 'Source deleted', value: 'source-deleted' },
  { label: 'Unverifiable', value: 'unverifiable' },
  { label: 'Invalidated', value: 'invalidated' },
  { label: 'Current', value: 'current' },
  { label: 'Resolved only', value: 'resolved' },
];

/** Source freshness for a row, in words. Only what the backend already authorized: an unreadable source is "unknown". */
export function freshnessLabel(r: Pick<IssueRow, 'freshness' | 'oldestCheck'>, now: number): string {
  if (r.freshness === 'stale') return 'Source check overdue';
  if (r.freshness === 'unknown') return 'Source freshness unknown';
  const t = r.oldestCheck === undefined ? undefined : relativeTime(r.oldestCheck, now);
  return t ? `Sources checked ${t}` : 'Sources checked';
}

/** Filter state as the UI holds it. Strings are raw input: payloadOf and filterError decide what may be sent. */
export interface UiFilters { status: '' | StatusFilter; project: string; jiraStatus: string; stale: boolean; key: string }
export const NO_FILTERS: UiFilters = { status: '', project: '', jiraStatus: '', stale: false, key: '' };
/** One line saying which filters are applied, in the words of the controls. Empty when none is. */
export function filterSummary(f: UiFilters): string {
  const parts: string[] = [];
  if (f.key.trim()) parts.push(`issue key ${f.key.trim().toUpperCase()}`);
  const st = FILTER_OPTIONS.find((o) => o.value === f.status);
  if (f.status && st) parts.push(`context status: ${st.label}`);
  if (f.project) parts.push(`project: ${f.project}`);
  if (f.jiraStatus) parts.push(`Jira status: ${f.jiraStatus}`);
  if (f.stale) parts.push('stale sources only');
  return parts.length ? `Filtered by ${parts.join(', ')}.` : '';
}
export const filtersActive = (f: UiFilters): boolean => JSON.stringify(f) !== JSON.stringify(NO_FILTERS);
const KEY = /^[A-Z][A-Z0-9_]{1,9}-\d{1,9}$/;

/** Message for an input that the backend would refuse, or null. Shown next to the field instead of sending a doomed request. */
export function filterError(f: UiFilters): string | null {
  if (f.project !== '' && !PROJECT_KEY.test(f.project)) return 'A project key is 2 to 10 capital letters, digits or underscores, starting with a letter.';
  if (f.key.trim() !== '' && !KEY.test(f.key.trim().toUpperCase())) return 'Enter a full issue key, such as PAY-123.';
  return null;
}

/** The request body for the active filters. Empty fields are left out. */
export function payloadOf(f: UiFilters): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  if (f.status) p['contract'] = [f.status];
  if (f.project) p['project'] = f.project;
  if (f.jiraStatus) p['jiraStatus'] = f.jiraStatus;
  if (f.stale) p['stale'] = true;
  if (f.key.trim()) p['key'] = f.key.trim().toUpperCase();
  return p;
}

/** Hands out ticket numbers; only the newest ticket is current. A slow reply for an old filter must not replace a newer one. */
export function latestOnly() {
  let n = 0;
  return { next: () => ++n, isCurrent: (t: number) => t === n };
}

/** First row per issue wins (an issue that straddles two scan windows is returned twice, with identical content). The merged list is re-sorted so the urgency order holds across pages, not only inside one window. */
export function mergeRows(existing: readonly IssueRow[], incoming: readonly IssueRow[]): IssueRow[] {
  const seen = new Set(existing.map((r) => r.issueId));
  return [...existing, ...incoming.filter((r) => !seen.has(r.issueId) && seen.add(r.issueId))].sort(compareUrgency);
}

export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
