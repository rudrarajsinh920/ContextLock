// Context contract lifecycle as pure functions. Each step takes a snapshot and returns either an
// error or the Change to commit atomically (contract revision gate + assumptions + audit events).
// Nothing here reads storage, calls Atlassian APIs or checks permissions: the service does that.
import { createHash } from 'node:crypto';
import { EXCERPT_LIMIT, capturePage, check } from '../anchoring/anchor';
import { excerptDiff } from './diff';
import {
  MAX_ASSUMPTIONS, MAX_REASON_LENGTH, MAX_TEXT_LENGTH, MAX_TOTAL_ASSUMPTIONS, RESOLUTION_KINDS,
  type Actor, type Assumption, type AuditAction, type AuditEvent, type Candidate, type Change, type ChangeReason,
  type ContractSnapshot, type ResolutionKind, type SourceAnchor,
} from './model';

export type Result<T, E extends string> = { ok: true; value: T } | { ok: false; error: E };
const fail = <E extends string>(error: E): { ok: false; error: E } => ({ ok: false, error });

/** What the app saw when it fetched a page. `unavailable` is a 404 or 403: missing OR no permission. */
export type Observation =
  | { kind: 'page'; pageId: string; version: number; status: 'current' | 'archived' | 'trashed' | 'deleted' | 'historical' | 'draft'; body: string }
  | { kind: 'unavailable'; pageId: string };

export function emptySnapshot(issueId: string, now: string): ContractSnapshot {
  return { contract: { issueId, rev: 0, updatedAt: now }, assumptions: [] };
}

/** Collects changed assumptions and numbered audit events for one commit. */
function changeBuilder(snap: ContractSnapshot, now: string) {
  const rev = snap.contract.rev + 1;
  const assumptions: Assumption[] = [];
  const audit: AuditEvent[] = [];
  return {
    put(a: Assumption, actor: Actor, action: AuditAction, extra: Partial<AuditEvent> = {}) {
      assumptions.push(a);
      audit.push({ id: `${snap.contract.issueId}:${rev}:${audit.length}`, issueId: snap.contract.issueId, rev, at: now, actor, action, assumptionId: a.id, ...extra });
    },
    build(): Change | null {
      if (!assumptions.length) return null;
      return { issueId: snap.contract.issueId, expectedRev: snap.contract.rev, contract: { issueId: snap.contract.issueId, rev, updatedAt: now }, assumptions, audit };
    },
  };
}

const SYSTEM: Actor = { kind: 'system' };

function cleanReason(reason: string): Result<string, 'reason-required' | 'reason-too-long'> {
  const r = reason.trim();
  if (!r) return fail('reason-required');
  if (r.length > MAX_REASON_LENGTH) return fail('reason-too-long');
  return { ok: true, value: r };
}

export function addAssumption(
  snap: ContractSnapshot,
  input: { id: string; text: string; source: SourceAnchor; actor: Actor; expectedRev: number },
  now: string,
): Result<Change, 'stale-revision' | 'text-required' | 'text-too-long' | 'too-many-assumptions' | 'too-many-total' | 'duplicate-id'> {
  if (input.expectedRev !== snap.contract.rev) return fail('stale-revision');
  const text = input.text.trim();
  if (!text) return fail('text-required');
  if (text.length > MAX_TEXT_LENGTH) return fail('text-too-long');
  // Resolved assumptions do not count toward the 10 (the system never rewrites them), but every row counts toward the ceiling.
  if (snap.assumptions.filter((a) => !a.resolution).length >= MAX_ASSUMPTIONS) return fail('too-many-assumptions');
  if (snap.assumptions.length >= MAX_TOTAL_ASSUMPTIONS) return fail('too-many-total');
  if (snap.assumptions.some((a) => a.id === input.id)) return fail('duplicate-id');
  const b = changeBuilder(snap, now);
  const a: Assumption = {
    id: input.id, issueId: snap.contract.issueId, text, source: input.source, status: 'current', lastObservedVersion: input.source.pageVersion,
  };
  b.put(a, input.actor, 'assumption-added', { toVersion: input.source.pageVersion, toHash: input.source.anchor.hash });
  return { ok: true, value: b.build()! };
}

/**
 * Applies one fetched page (or a failed fetch) to every assumption anchored to that page.
 * Returns null when nothing changes: duplicate and out-of-order events then cost no write.
 * The version gate uses the version of the page that was fetched, never the event's version.
 */
export function applyObservation(snap: ContractSnapshot, obs: Observation, now: string): Change | null {
  const b = changeBuilder(snap, now);
  for (const a of snap.assumptions) {
    if (a.source.pageId !== obs.pageId || a.status === 'invalidated' || a.status === 'source-deleted') continue;

    if (obs.kind === 'unavailable') {
      // Needs-revalidation already waits for a human; keep its diff rather than overwrite it.
      if (a.status === 'current') b.put({ ...a, status: 'unverifiable' }, SYSTEM, 'source-unavailable');
      continue;
    }
    if (obs.status === 'trashed' || obs.status === 'deleted') {
      const { pending: _dropped, ...rest } = a;
      b.put({ ...rest, status: 'source-deleted' }, SYSTEM, 'source-deleted', { toVersion: obs.version });
      continue;
    }
    // Unverifiable is re-checked even at the same version: access may have come back.
    if (obs.version <= a.lastObservedVersion && a.status !== 'unverifiable') continue;

    const anchor = a.source.anchor;
    const result = check(anchor, obs.body);
    const base = { ...a, lastObservedVersion: Math.max(obs.version, a.lastObservedVersion) };
    if (result.status === 'unchanged' && !result.lossy) {
      // The pinned text is back or never changed: true to say "unchanged since the last human check".
      const { pending: _cleared, ...rest } = base;
      b.put({ ...rest, status: 'current' }, SYSTEM, a.status === 'unverifiable' ? 'source-restored' : 'change-ignored',
        { fromVersion: a.lastObservedVersion, toVersion: obs.version });
      continue;
    }

    const reason: ChangeReason = result.status === 'unchanged' ? 'normalization-uncertain'
      : result.status === 'relocated' ? 'section-relocated'
      : result.status === 'ambiguous' ? 'section-ambiguous'
      : result.status === 'anchor-lost' ? 'anchor-lost'
      : 'section-changed';
    let candidate: Candidate | undefined;
    if (anchor.scope === 'page') {
      const p = capturePage(obs.body);
      candidate = { key: '', occurrence: 1, hash: p.hash, strictHash: p.strictHash!, excerpt: p.excerpt, suggestion: false };
    } else if (result.match) {
      const m = result.match;
      candidate = { key: m.key, occurrence: m.occurrence, hash: m.hash, strictHash: m.strictHash, excerpt: m.text.slice(0, EXCERPT_LIMIT), suggestion: result.suggestion === true };
    }
    const pending = { reason, observedVersion: obs.version, diff: excerptDiff(anchor.excerpt, candidate?.excerpt ?? ''), ...(candidate ? { candidate } : {}) };
    b.put({ ...base, status: 'needs-revalidation', pending }, SYSTEM, 'change-detected', {
      fromVersion: a.source.pageVersion, toVersion: obs.version, fromHash: anchor.hash, ...(candidate ? { toHash: candidate.hash } : {}), reason,
    });
  }
  return b.build();
}

/**
 * Opaque identity of the evidence a reviewer is shown for a pending change: which assumption and source page, the
 * pinned anchor (the left side of the diff), and the observed version and candidate (the right side). It is
 * computed once here, handed to the panel, and compared again in revalidate, so the two cannot drift. A decision
 * that carries a different id was made about evidence that is no longer the stored evidence, even when the
 * contract revision was refreshed in between. Undefined when there is nothing to confirm.
 */
export function evidenceIdOf(a: Assumption): string | undefined {
  const p = a.pending;
  const c = p?.candidate;
  if (a.status !== 'needs-revalidation' || !p || !c) return undefined;
  const k = a.source.anchor;
  return createHash('sha256').update(JSON.stringify([
    'contextlock-evidence-v1', a.id, a.source.pageId, a.source.pageVersion,
    k.scope, k.key, k.occurrence, k.hash, k.strictHash ?? null, k.excerpt,
    p.reason, p.observedVersion, c.key, c.occurrence, c.hash, c.strictHash, c.excerpt, c.suggestion,
  ])).digest('hex');
}

export function revalidate(
  snap: ContractSnapshot,
  input: { assumptionId: string; decision: 'still-valid' | 'invalidated'; reason: string; followUpIssueKey?: string; actor: Actor; expectedRev: number; evidenceId?: string },
  now: string,
): Result<Change, 'stale-revision' | 'not-found' | 'reason-required' | 'reason-too-long' | 'nothing-to-confirm' | 'already-invalidated' | 'bad-follow-up' | 'evidence-required' | 'stale-evidence'> {
  if (input.expectedRev !== snap.contract.rev) return fail('stale-revision');
  const a = snap.assumptions.find((x) => x.id === input.assumptionId);
  if (!a) return fail('not-found');
  const reason = cleanReason(input.reason);
  if (!reason.ok) return reason;
  const b = changeBuilder(snap, now);
  const { pending, ...rest } = a;

  if (input.decision === 'invalidated') {
    if (a.status === 'invalidated') return fail('already-invalidated');
    if (input.followUpIssueKey !== undefined && !/^[A-Z][A-Z0-9_]*-\d+$/.test(input.followUpIssueKey)) return fail('bad-follow-up');
    b.put({ ...rest, status: 'invalidated', ...(input.followUpIssueKey ? { followUpIssueKey: input.followUpIssueKey } : {}) },
      input.actor, 'invalidated', { reason: reason.value });
    return { ok: true, value: b.build()! };
  }

  // still-valid: the human read the diff for the observed version (bound by evidenceId) and pins that version.
  const c = pending?.candidate;
  if (a.status !== 'needs-revalidation' || !pending || !c) return fail('nothing-to-confirm');
  // The confirmation is about the evidence the human was shown, not about whatever is stored now. Nothing is built on a mismatch.
  if (!input.evidenceId) return fail('evidence-required');
  if (input.evidenceId !== evidenceIdOf(a)) return fail('stale-evidence');
  const source: SourceAnchor = {
    ...a.source,
    pageVersion: pending.observedVersion,
    anchor: { scope: a.source.anchor.scope, key: c.key, occurrence: c.occurrence, hash: c.hash, excerpt: c.excerpt, strictHash: c.strictHash },
  };
  b.put({ ...rest, status: 'current', source }, input.actor, 'revalidated', {
    fromVersion: a.source.pageVersion, toVersion: pending.observedVersion, fromHash: a.source.anchor.hash, toHash: c.hash, reason: reason.value,
  });
  return { ok: true, value: b.build()! };
}

/**
 * Closes out an invalidated assumption as superseded (replaced by another assumption on this contract) or
 * retired. A second, separate human step after invalidating: the invalidation, its audit event and the
 * source evidence stay untouched, and resolved is terminal. Writes one assumption and one audit event.
 */
export function resolve(
  snap: ContractSnapshot,
  input: { assumptionId: string; kind: ResolutionKind; supersededBy?: string; reason: string; actor: Extract<Actor, { kind: 'user' }>; expectedRev: number },
  now: string,
): Result<Change, 'stale-revision' | 'not-found' | 'reason-required' | 'reason-too-long' | 'not-invalidated' | 'already-resolved' | 'bad-replacement' | 'bad-kind' | 'user-required'> {
  // Typed as a user, but this is also the line of defence for callers that bypass the types: the scheduler must never resolve.
  if (input.actor.kind !== 'user') return fail('user-required');
  if (!RESOLUTION_KINDS.includes(input.kind)) return fail('bad-kind');
  if (input.expectedRev !== snap.contract.rev) return fail('stale-revision');
  const a = snap.assumptions.find((x) => x.id === input.assumptionId);
  if (!a) return fail('not-found');
  const reason = cleanReason(input.reason);
  if (!reason.ok) return reason;
  if (a.resolution) return fail('already-resolved');
  if (a.status !== 'invalidated') return fail('not-invalidated');

  if (input.kind === 'retired') {
    if (input.supersededBy !== undefined) return fail('bad-replacement');
  } else {
    // The replacement must be a live assumption of this same contract: never itself, never resolved or invalidated.
    const target = input.supersededBy === undefined || input.supersededBy === a.id
      ? undefined
      : snap.assumptions.find((x) => x.id === input.supersededBy);
    if (!target || target.resolution || target.status === 'invalidated') return fail('bad-replacement');
  }

  const b = changeBuilder(snap, now);
  b.put(
    { ...a, resolution: { kind: input.kind, ...(input.supersededBy !== undefined ? { supersededBy: input.supersededBy } : {}), at: now, by: input.actor.accountId } },
    input.actor, input.kind, { reason: reason.value, ...(input.supersededBy !== undefined ? { relatedAssumptionId: input.supersededBy } : {}) },
  );
  return { ok: true, value: b.build()! };
}

/** Points an assumption at a section the user picked (the service captures it as the user). */
export function reanchor(
  snap: ContractSnapshot,
  input: { assumptionId: string; source: SourceAnchor; reason: string; actor: Actor; expectedRev: number },
  now: string,
): Result<Change, 'stale-revision' | 'not-found' | 'already-resolved' | 'reason-required' | 'reason-too-long'> {
  if (input.expectedRev !== snap.contract.rev) return fail('stale-revision');
  const a = snap.assumptions.find((x) => x.id === input.assumptionId);
  if (!a) return fail('not-found');
  // Resolved is terminal. Without this, the spread below would carry `resolution` onto a current assumption.
  if (a.resolution) return fail('already-resolved');
  const reason = cleanReason(input.reason);
  if (!reason.ok) return reason;
  const { pending: _cleared, followUpIssueKey: _f, ...rest } = a;
  const b = changeBuilder(snap, now);
  b.put({ ...rest, status: 'current', source: input.source, lastObservedVersion: input.source.pageVersion }, input.actor, 're-anchored', {
    fromVersion: a.source.pageVersion, toVersion: input.source.pageVersion, fromHash: a.source.anchor.hash, toHash: input.source.anchor.hash, reason: reason.value,
  });
  return { ok: true, value: b.build()! };
}
