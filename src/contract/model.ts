// Context contract data model. Pure types and constants: no Forge, network or storage access.
//
// A contract belongs to one Jira issue. Each assumption is one statement anchored to one
// Confluence section (or a whole page). The anchor records the page version and section hash a
// human last checked. The audit log is append-only: one record per state change.
import type { Anchor } from '../anchoring/anchor';

/** Shown with every status, in the panel and in the Rovo action output. */
/** A "current" assumption with no successful source check for this long is shown as unverifiable. */
export const STALE_AFTER_HOURS = 3;

export const DISCLAIMER = 'Current means the sources of the active (unresolved) assumptions have not changed since a human last checked them. '
  + 'It does not mean the code is correct, that the assumptions were right, or that no other context matters.';

/**
 * shortcut: a contract holds at most 10 unresolved assumptions, so one system commit (contract + every
 * assumption + one audit event each = 21) stays within the 25-operation Custom Entity Store transaction
 * limit. Resolved assumptions are invalidated, which the system never rewrites, so they do not count.
 * Upgrade by splitting system commits per page if customers need more.
 */
export const MAX_ASSUMPTIONS = 10;
/**
 * Hard ceiling including resolved assumptions. It bounds what get() reads and what the panel renders; it
 * is a choice, not a Forge limit. A full contract needs a new issue or a later decision (M9.6 design D1).
 */
export const MAX_TOTAL_ASSUMPTIONS = 30;
export const MAX_TEXT_LENGTH = 500;
export const MAX_REASON_LENGTH = 1000;

export type Actor = { kind: 'user'; accountId: string } | { kind: 'system' };

export interface SourceAnchor {
  kind: 'confluence-page';
  /** Confluence page id (numeric string, as in the v2 API and event payloads). */
  pageId: string;
  /** Page version a human last checked this assumption against. */
  pageVersion: number;
  anchor: Anchor;
}

export const ASSUMPTION_STATUSES = ['current', 'needs-revalidation', 'unverifiable', 'source-deleted', 'invalidated'] as const;
export type AssumptionStatus = (typeof ASSUMPTION_STATUSES)[number];

export const CHANGE_REASONS = ['section-changed', 'section-relocated', 'section-ambiguous', 'anchor-lost', 'normalization-uncertain'] as const;
export type ChangeReason = (typeof CHANGE_REASONS)[number];

export interface DiffOp { op: 'equal' | 'insert' | 'delete'; text: string }
export interface ExcerptDiff {
  ops: DiffOp[];
  /** Both excerpts are the same text. With a changed hash this means the change is outside the excerpt or invisible to normalization. */
  identical: boolean;
  /** An excerpt hit the length limit: the change may be past the part that is shown. */
  truncated: boolean;
}

/** Where the anchored section points in the observed version, when the engine found one. */
export interface Candidate {
  key: string;
  occurrence: number;
  hash: string;
  strictHash: string;
  excerpt: string;
  /** Only a similarity suggestion: a human must confirm it is the same section. */
  suggestion: boolean;
}

export interface PendingChange {
  reason: ChangeReason;
  observedVersion: number;
  candidate?: Candidate;
  diff: ExcerptDiff;
}

export const RESOLUTION_KINDS = ['superseded', 'retired'] as const;
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number];

/**
 * How a human closed out an invalidated assumption. Additive: the status stays 'invalidated', so the
 * original decision, its audit event and the source evidence are untouched. Write-once and terminal.
 * The reason lives on the audit event, like every other reason.
 */
export interface Resolution {
  kind: ResolutionKind;
  /** Present exactly when kind is 'superseded': another assumption on the same contract. */
  supersededBy?: string;
  /** Time of the resolving commit. */
  at: string;
  /** Account id of the human who resolved it. */
  by: string;
}

export interface Assumption {
  id: string;
  issueId: string;
  text: string;
  source: SourceAnchor;
  status: AssumptionStatus;
  /** Newest page version the app has compared. Gates duplicate and out-of-order events. */
  lastObservedVersion: number;
  /** Present exactly when status is needs-revalidation. */
  pending?: PendingChange;
  followUpIssueKey?: string;
  /** Present only when status is invalidated. Resolved assumptions are never rewritten by the system. */
  resolution?: Resolution;
}

export interface Contract {
  issueId: string;
  /** Revision for compare-and-set. 0 means "no contract stored yet". */
  rev: number;
  updatedAt: string;
}

export const AUDIT_ACTIONS = ['assumption-added', 'change-ignored', 'change-detected', 'source-unavailable', 'source-restored',
  'source-deleted', 'revalidated', 'invalidated', 're-anchored', 'superseded', 'retired'] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEvent {
  /** `${issueId}:${rev}:${n}`: deterministic, so a retried commit cannot write a second copy. */
  id: string;
  issueId: string;
  rev: number;
  at: string;
  actor: Actor;
  action: AuditAction;
  assumptionId: string;
  fromVersion?: number;
  toVersion?: number;
  fromHash?: string;
  toHash?: string;
  reason?: string;
  /** For 'superseded': the replacement assumption on the same contract. */
  relatedAssumptionId?: string;
}

export interface ContractSnapshot {
  contract: Contract;
  assumptions: Assumption[];
}

/** One atomic write: the contract revision gate, the changed assumptions and their audit events. */
export interface Change {
  issueId: string;
  expectedRev: number;
  contract: Contract;
  assumptions: Assumption[];
  audit: AuditEvent[];
}

/** 'resolved': assumptions exist and every one is resolved, so nothing is being watched. */
export type ContractStatus = 'empty' | 'resolved' | AssumptionStatus;

// Worst first. "invalidated" is a human decision, so it ranks below the states that need one.
export const STATUS_SEVERITY: readonly AssumptionStatus[] = ['needs-revalidation', 'source-deleted', 'unverifiable', 'invalidated', 'current'];

/**
 * Dashboard order: worst contract status first, then more assumptions needing review, then issue key.
 * 'resolved' and 'empty' are not in STATUS_SEVERITY (indexOf gives -1), so they are ranked explicitly, after 'current'.
 * Without this a resolved-only issue sorted above every issue that needs attention.
 */
const urgencyRank = (s: ContractStatus): number => { const i = STATUS_SEVERITY.indexOf(s as AssumptionStatus); return i === -1 ? STATUS_SEVERITY.length + (s === 'resolved' ? 0 : 1) : i; };
export function compareUrgency(a: { contract: ContractStatus; needsReview: number; key: string }, b: { contract: ContractStatus; needsReview: number; key: string }): number {
  return urgencyRank(a.contract) - urgencyRank(b.contract) || b.needsReview - a.needsReview || a.key.localeCompare(b.key, 'en', { numeric: true });
}

/** An ISO timestamp as written by Deps.now(); anything else is treated as "never checked". */
export const isTimestamp = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(v) && !Number.isNaN(Date.parse(v));

/**
 * The contract status is the worst status among UNRESOLVED assumptions; all resolved gives 'resolved'.
 * Works on stored assumptions and on read-model views alike (both carry `resolution` when resolved).
 */
export function contractStatus(assumptions: readonly (Pick<Assumption, 'status'> & { resolution?: unknown })[]): ContractStatus {
  if (!assumptions.length) return 'empty';
  const open = assumptions.filter((a) => a.resolution === undefined);
  if (!open.length) return 'resolved';
  return STATUS_SEVERITY.find((s) => open.some((a) => a.status === s)) ?? 'current';
}
