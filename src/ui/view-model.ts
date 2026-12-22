// Presentation logic for the Jira issue panel: labels, lozenge appearances, error text and the
// word-diff layout. Pure and tested; the UI Kit components in index.tsx only render these values.
import {
  MAX_REASON_LENGTH, MAX_TEXT_LENGTH, STALE_AFTER_HOURS, STATUS_SEVERITY, type AssumptionStatus, type AuditAction, type ChangeReason, type ContractStatus, type ExcerptDiff, type ResolutionKind,
} from '../contract/model';
import type { UnverifiableReason } from '../contract/service';

// One constant drives the input cap, the counter and the server check.
export { MAX_REASON_LENGTH, MAX_TEXT_LENGTH };

// Semantic names only: the legacy names (default, removed, …) are remapped by the platform to colours we have not verified.
export type LozengeAppearance = 'success' | 'warning' | 'danger' | 'information' | 'neutral';

// Bold means a person must act now. Two pairs share a hue on purpose (unverifiable and needs-revalidation,
// invalidated and source-deleted); bold and the label tell them apart. Summaries describe the whole contract.
export const STATUS: Record<ContractStatus, { label: string; appearance: LozengeAppearance; isBold: boolean; summary: string }> = {
  current: { label: 'Current', appearance: 'success', isBold: false, summary: 'The source of every active assumption matches what a person last checked. Resolved assumptions are closed out and not checked.' },
  'needs-revalidation': { label: 'Needs review', appearance: 'warning', isBold: true, summary: 'A pinned source changed. Review each change before relying on this work.' },
  unverifiable: { label: 'Unverifiable', appearance: 'warning', isBold: false, summary: 'ContextLock cannot check at least one pinned source. Treat those assumptions as unconfirmed.' },
  'source-deleted': { label: 'Source deleted', appearance: 'danger', isBold: true, summary: 'A pinned source page was deleted or moved to the trash. Review the affected assumptions.' },
  invalidated: { label: 'Invalidated', appearance: 'danger', isBold: false, summary: 'A person marked at least one active assumption as no longer true. Do not rely on it. It waits for someone to resolve it, and no source change needs review for this.' },
  empty: { label: 'No assumptions', appearance: 'neutral', isBold: false, summary: 'Pin the Confluence sections this work depends on, so you hear when they change.' },
  // Neutral, never success or danger: not "Current" (nothing is checked any more) and not red (the decisions are closed).
  // It shares neutral with "No assumptions" on purpose: both mean nothing is being watched. The labels differ.
  resolved: { label: 'No active assumptions', appearance: 'neutral', isBold: false, summary: 'Every assumption is resolved, so ContextLock is not watching any source for this issue. Resolving closes a decision; it does not prove the work is correct.' },
};

const ATTENTION: readonly AssumptionStatus[] = ['needs-revalidation', 'source-deleted', 'unverifiable'];

// Display order. An unresolved invalidated assumption waits in "No longer true" until a person resolves it; it never inflates the attention count.
// "Resolved" is chosen by the presence of a resolution, not by a status (a resolved assumption is still invalidated), so it lists no statuses.
export const GROUPS: readonly { id: string; heading: string; statuses: readonly AssumptionStatus[] }[] = [
  { id: 'attention', heading: 'Needs attention', statuses: ATTENTION },
  { id: 'invalidated', heading: 'No longer true', statuses: ['invalidated'] },
  { id: 'current', heading: 'Current', statuses: ['current'] },
  { id: 'resolved', heading: 'Resolved', statuses: [] },
];

/** Non-empty groups in display order; each sorted worst first by the same severity as the contract status, ties in pin order. */
export function groupAssumptions<T extends { status: AssumptionStatus; resolution?: unknown }>(items: readonly T[]): { id: string; heading: string; items: T[] }[] {
  const rank = (s: AssumptionStatus) => STATUS_SEVERITY.indexOf(s);
  const groupOf = (a: T) => (a.resolution !== undefined ? 'resolved' : GROUPS.find((g) => g.statuses.includes(a.status))?.id);
  return GROUPS
    .map((g) => ({ id: g.id, heading: g.heading, items: items.filter((a) => groupOf(a) === g.id).sort((x, y) => rank(x.status) - rank(y.status)) }))
    .filter((g) => g.items.length > 0);
}


/** "2 of 5 need attention", or null when nothing does. */
export function attentionText(items: readonly { status: AssumptionStatus }[]): string | null {
  const n = items.filter((a) => ATTENTION.includes(a.status)).length;
  return n ? `${n} of ${items.length} ${n === 1 ? 'needs' : 'need'} attention` : null;
}

export const REASON_TEXT: Record<ChangeReason, string> = {
  'section-changed': 'The section text changed.',
  'section-relocated': 'The section moved or was renamed. A likely match was found.',
  'section-ambiguous': 'Several sections now match. Pick the right one.',
  'anchor-lost': 'The section can no longer be found on the page.',
  'normalization-uncertain': 'A change was detected that the text comparison cannot show (spacing, code formatting or markup).',
};

export const UNVERIFIABLE_TEXT: Record<UnverifiableReason, string> = {
  'source-unavailable': 'ContextLock cannot read the source page. It may have been deleted, moved or restricted.',
  'check-overdue': `ContextLock has not been able to check the source for over ${STALE_AFTER_HOURS} hours. Treat this as unverified until the next successful check.`,
  'no-access': 'You cannot read the source page, so ContextLock cannot show its state.',
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Same tolerance the service allows for clocks that run slightly ahead.
const MAX_CLOCK_SKEW_MS = 5 * MINUTE;
const parseTime = (at: string | undefined): number => (at === undefined ? NaN : Date.parse(at));

/** Exact local time for a tooltip, or null when the time is missing or malformed. */
export function absoluteTime(at: string | undefined): string | null {
  const t = parseTime(at);
  return Number.isNaN(t) ? null : new Date(t).toLocaleString();
}

/** "just now", "5 minutes ago", "yesterday", … up to 7 days, then the date. Null for a missing or malformed time. */
export function relativeTime(at: string | undefined, now: number): string | null {
  const t = parseTime(at);
  if (Number.isNaN(t)) return null;
  const age = now - t;
  if (age < -MAX_CLOCK_SKEW_MS || age >= 7 * DAY) return new Date(t).toLocaleDateString();
  if (age < MINUTE) return 'just now';
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (age < HOUR) return rtf.format(-Math.floor(age / MINUTE), 'minute');
  if (age < DAY) return rtf.format(-Math.floor(age / HOUR), 'hour');
  return rtf.format(-Math.floor(age / DAY), 'day');
}

/** Local clock time ("14:05") for rows under a day heading, or null for a malformed time. */
export function clockTime(at: string | undefined): string | null {
  const t = parseTime(at);
  return Number.isNaN(t) ? null : new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "Today", "Yesterday" or the local date, by the viewer's calendar; null for a malformed time. */
export function dayLabel(at: string | undefined, now: number): string | null {
  const t = parseTime(at);
  if (Number.isNaN(t)) return null;
  const day = new Date(t).toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === new Date(now).toDateString()) return 'Today';
  if (day === yesterday.toDateString()) return 'Yesterday';
  return new Date(t).toLocaleDateString();
}

export interface HistoryRow<E> { event: E; count: number }

/**
 * History grouped by day, in the given newest-first order. Display only: inside an unbroken same-day run of
 * system "change-ignored" events, each assumption's checks merge into one row with a count (one page edit
 * writes one per assumption, so they interleave). Any other event ends the run. Every event is counted once.
 */
export function historyRows<E extends { at: string; action: AuditAction; actor: { kind: string }; assumptionId: string }>(
  events: readonly E[], now: number,
): { day: string; rows: HistoryRow<E>[] }[] {
  const days: { day: string; rows: HistoryRow<E>[] }[] = [];
  let run: Map<string, HistoryRow<E>> | null = null;
  for (const e of events) {
    const day = dayLabel(e.at, now) ?? 'Unknown date';
    let group = days[days.length - 1];
    if (!group || group.day !== day) { group = { day, rows: [] }; days.push(group); run = null; }
    if (e.actor.kind !== 'system' || e.action !== 'change-ignored') { run = null; group.rows.push({ event: e, count: 1 }); continue; }
    run ??= new Map();
    const row = run.get(e.assumptionId);
    if (row) { row.count++; continue; }
    const fresh = { event: e, count: 1 };
    run.set(e.assumptionId, fresh);
    group.rows.push(fresh);
  }
  return days;
}

/** "Source last checked …", or null when there is no valid check time (never "Invalid Date"). */
export function checkedText(at: string | undefined, now = Date.now()): string | null {
  const rel = relativeTime(at, now);
  return rel === null ? null : `Source last checked ${rel}`;
}

export const ACTION_TEXT: Record<AuditAction, string> = {
  'assumption-added': 'Added assumption',
  'change-ignored': 'Edit checked, section unchanged',
  'change-detected': 'Change detected',
  'source-unavailable': 'Source became unreadable',
  'source-restored': 'Source readable again',
  'source-deleted': 'Source deleted',
  revalidated: 'Confirmed still valid',
  invalidated: 'Marked no longer true',
  're-anchored': 'Re-anchored',
  superseded: 'Marked superseded',
  retired: 'Marked retired',
};

const ERROR_TEXT: Record<string, string> = {
  forbidden: 'You need permission to edit this issue to do that.',
  'forbidden-source': 'You need read access to the Confluence page to do that.',
  'stale-revision': 'Someone changed this contract while you were working. The panel has reloaded; check it and try again.',
  'bad-page-reference': 'Paste a Confluence page link or a numeric page ID.',
  'source-unavailable': 'That page does not exist or you cannot read it.',
  'source-transient': 'Confluence did not respond. Try again in a moment.',
  transient: 'Jira did not respond. Try again in a moment.',
  'section-not-found': 'That section is no longer on the page. Reload the section list.',
  'text-required': 'Write the assumption first.',
  'text-too-long': 'Keep the assumption under 500 characters.',
  'too-many-assumptions': 'A contract holds at most 10 unresolved assumptions. Resolve one to make room.',
  'too-many-total': 'This contract has reached 30 assumptions, including resolved ones. It cannot take another.',
  'not-invalidated': 'Only an assumption marked no longer true can be resolved.',
  'already-resolved': 'This assumption is already resolved.',
  'bad-replacement': 'Choose another assumption that is still active as the replacement.',
  'reason-required': 'Give a reason for this decision.',
  'reason-too-long': 'Keep the reason under 1,000 characters.',
  'nothing-to-confirm': 'There is no detected change to confirm.',
  'stale-evidence': 'The source changed after you opened this review, so nothing was recorded. Review the latest evidence before deciding.',
  'evidence-required': 'This decision is missing the evidence you reviewed, so nothing was recorded. Reload the panel and review again.',
  'already-invalidated': 'This assumption is already invalidated.',
  'bad-follow-up': 'Use an issue key like PAY-123.',
  'not-found': 'This assumption no longer exists. Reload the panel.',
  'bad-request': 'The request was not valid. Reload the panel.',
};

/** Unknown codes never echo their input: error codes come from the backend but are not trusted text. */
export const errorText = (code: string): string =>
  Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code]! : 'Something went wrong. Reload the panel and try again.';

const ERROR_GROUPS: [title: string, codes: string[]][] = [
  ['Permission needed', ['forbidden', 'forbidden-source']],
  ['Contract was updated', ['stale-revision', 'stale-evidence']],
  ['Service did not respond', ['source-transient', 'transient']],
  ['Page or section not found', ['bad-page-reference', 'source-unavailable', 'section-not-found']],
  ['Check the form', ['text-required', 'text-too-long', 'reason-required', 'reason-too-long', 'bad-follow-up', 'bad-replacement']],
  ['Contract is full', ['too-many-assumptions', 'too-many-total']],
  ['Panel is out of date', ['evidence-required', 'nothing-to-confirm', 'already-invalidated', 'already-resolved', 'not-invalidated', 'not-found', 'bad-request']],
];
const ERROR_TITLE: Record<string, string> = Object.fromEntries(ERROR_GROUPS.flatMap(([title, codes]) => codes.map((c) => [c, title])));

/** Short title for the error message box. Like errorText, unknown codes never echo their input. */
export const errorTitle = (code: string): string =>
  Object.hasOwn(ERROR_TITLE, code) ? ERROR_TITLE[code]! : 'Something went wrong';

/**
 * Rejections that mean the dialog was built on state that no longer holds. The backend recorded nothing, so the
 * dialog closes and the panel reloads: it must never stay open on an old snapshot that a later submit could
 * combine with a fresh revision.
 */
const STALE_DECISION_CODES: ReadonlySet<string> = new Set([
  'stale-revision', 'stale-evidence', 'evidence-required', 'nothing-to-confirm', 'already-invalidated', 'already-resolved',
  'not-invalidated', 'not-found', 'bad-replacement',
]);
export const isStaleDecision = (code: string): boolean => STALE_DECISION_CODES.has(code);

/** Shown after a stale dialog closes. Fixed text: nothing from the backend is echoed. */
export const staleDecisionNotice = (kind: 'review' | 'resolve'): string => kind === 'review'
  ? 'Nothing was recorded: this assumption or its source changed while your review was open. The panel has been refreshed. Review the latest evidence before deciding again.'
  : 'Nothing was recorded: this assumption or its replacement changed while the dialog was open. The panel has been refreshed. Check it and try again.';

/** Known error codes, so tests can check every one has a title. */
export const ERROR_CODES: readonly string[] = Object.keys(ERROR_TEXT);

const PAGE_ID = /^\d{1,20}$/;

/** Site-relative page link built from the numeric id only, so no API-supplied URL ever reaches an href. */
export function pageHref(pageId: string): string | null {
  return PAGE_ID.test(pageId) ? `/wiki/pages/viewpage.action?pageId=${pageId}` : null;
}

export const sectionText = (key: string | undefined): string => (key ? `Section "${key}"` : 'Whole page');

const words = (n: number) => `${n} ${n === 1 ? 'word' : 'words'}`;

/** "3 words removed, 2 added"; null when the diff adds and removes nothing (the identical note covers that). */
export function diffSummary(diff: ExcerptDiff): string | null {
  const count = (op: 'insert' | 'delete') =>
    diff.ops.filter((o) => o.op === op).reduce((n, o) => n + o.text.split(/\s+/).filter(Boolean).length, 0);
  const removed = count('delete');
  const added = count('insert');
  if (removed && added) return `${words(removed)} removed, ${added} added`;
  if (removed) return `${words(removed)} removed`;
  if (added) return `${words(added)} added`;
  return null;
}

/** "475 characters left". The server counts UTF-16 units like maxLength does, so text.length matches; never negative. */
export function charsLeft(text: string, max: number): string {
  const n = Math.max(0, max - text.length);
  return `${n} ${n === 1 ? 'character' : 'characters'} left`;
}

export const WHOLE_PAGE_HELP = 'ContextLock watches the whole page. Any change to the page asks for a review. Pick a section to be asked only when that section changes.';

export type Decision = 'still-valid' | 'invalidated';

/** Review modal copy per decision. The destructive one is the only danger button. */
export const DECISION: Record<Decision, { option: string; button: string; appearance: 'primary' | 'danger'; reasonPlaceholder: string }> = {
  'still-valid': { option: 'Still valid: the source changed, but the assumption still holds', button: 'Confirm still valid', appearance: 'primary', reasonPlaceholder: 'Why the assumption still holds' },
  invalidated: { option: 'No longer true: the assumption does not hold any more', button: 'Mark no longer true', appearance: 'danger', reasonPlaceholder: 'Why it is no longer true' },
};

export const RESOLVE_INTRO = 'This assumption was marked no longer true. Resolving records what happened next. It closes an assumption-management decision; it does not prove the implementation is correct.';
export const NO_REPLACEMENT_HELP = 'There is no other active assumption to replace it. Pin the replacement first, then resolve this one.';
export const REPLACEMENT_HELP = 'The replacement stays on the contract and keeps being watched.';

/** Resolve modal copy per resolution. Both are housekeeping, so neither is a danger button. */
export const RESOLUTION_COPY: Record<ResolutionKind, { option: string; button: string; reasonPlaceholder: string; lozenge: string }> = {
  superseded: { option: 'Superseded: replaced by another assumption', button: 'Mark superseded', reasonPlaceholder: 'Why the other assumption replaces this one', lozenge: 'Superseded' },
  retired: { option: 'Retired: no longer applicable', button: 'Mark retired', reasonPlaceholder: 'Why this no longer applies', lozenge: 'Retired' },
};

/** Row lozenge for a resolved assumption: neutral and not bold, because the decision is closed. */
export const resolutionLozenge = (kind: ResolutionKind): { label: string; appearance: LozengeAppearance; isBold: boolean } =>
  ({ label: RESOLUTION_COPY[kind].lozenge, appearance: 'neutral', isBold: false });

/** "Replaced by: …" or "No longer applicable". The replacement text is Jira-side; a missing one is never invented. */
export function resolutionText(resolution: { kind: ResolutionKind; supersededBy?: string }, byId: ReadonlyMap<string, string>): string {
  if (resolution.kind === 'retired') return 'No longer applicable';
  const text = resolution.supersededBy === undefined ? undefined : byId.get(resolution.supersededBy);
  return text === undefined ? 'Replaced by an assumption that is no longer on this contract' : `Replaced by: ${text}`;
}

const OPTION_LENGTH = 80;
/** Choices for "Replaced by": other assumptions that are active (not invalidated, not resolved), text shortened for the list. */
export function replacementOptions(items: readonly { id: string; text: string; status: AssumptionStatus; resolution?: unknown }[], selfId: string): { label: string; value: string }[] {
  return items
    .filter((a) => a.id !== selfId && a.resolution === undefined && a.status !== 'invalidated')
    .map((a) => ({ label: a.text.length > OPTION_LENGTH ? `${a.text.slice(0, OPTION_LENGTH - 1)}…` : a.text, value: a.id }));
}

export interface DiffSegment { kind: 'same' | 'added' | 'removed'; text: string }

const KIND = { equal: 'same', insert: 'added', delete: 'removed' } as const;

/** Lays out a word diff. Unchanged runs keep `context` words next to each change; the rest becomes "…". */
export function diffView(diff: ExcerptDiff, context = 12): { segments: DiffSegment[]; note?: string } {
  const segments = diff.ops.map((op, i): DiffSegment => {
    if (op.op !== 'equal') return { kind: KIND[op.op], text: op.text };
    const words = op.text.split(' ');
    const hasBefore = i > 0;
    const hasAfter = i < diff.ops.length - 1;
    if (words.length <= context * (Number(hasBefore) + Number(hasAfter)) || (!hasBefore && !hasAfter)) return { kind: 'same', text: op.text };
    if (hasBefore && hasAfter) return { kind: 'same', text: [...words.slice(0, context), '…', ...words.slice(-context)].join(' ') };
    return { kind: 'same', text: hasAfter ? ['…', ...words.slice(-context)].join(' ') : [...words.slice(0, context), '…'].join(' ') };
  });
  if (diff.identical) return { segments, note: 'The change is not visible in the stored excerpt. Open the page to review it.' };
  if (diff.truncated) return { segments, note: 'The excerpt is shortened. The change may be beyond the part shown here.' };
  return { segments };
}
