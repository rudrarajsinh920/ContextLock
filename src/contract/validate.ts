// Runtime validation for records read back from storage. Storage returns `unknown`: every
// record is checked here before the lifecycle or check() sees it. Hand-written guards, no library.
import { EXCERPT_LIMIT, type Anchor } from '../anchoring/anchor';
import {
  ASSUMPTION_STATUSES, AUDIT_ACTIONS, CHANGE_REASONS, RESOLUTION_KINDS, isTimestamp,
  type Actor, type Assumption, type AuditEvent, type Candidate, type Contract, type ExcerptDiff, type PendingChange, type Resolution, type SourceAnchor,
} from './model';

export class InvalidRecordError extends Error {
  readonly path: string;
  constructor(path: string, problem: string) {
    super(`invalid stored record at ${path}: ${problem}`);
    this.name = 'InvalidRecordError';
    this.path = path;
  }
}

type Obj = Record<string, unknown>;
const HEX64 = /^[0-9a-f]{64}$/;
const PAGE_ID = /^\d{1,20}$/;
// Same shape the resolver accepts for an account id (src/forge/resolvers.ts); not imported, to keep this layer free of Forge code.
const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new InvalidRecordError(path, 'expected an object');
  return v as Obj;
}
function str(o: Obj, k: string, path: string, opts: { max?: number; pattern?: RegExp; empty?: boolean } = {}): string {
  const v = o[k];
  const p = `${path}.${k}`;
  if (typeof v !== 'string') throw new InvalidRecordError(p, 'expected a string');
  if (!opts.empty && !v) throw new InvalidRecordError(p, 'must not be empty');
  if (opts.max !== undefined && v.length > opts.max) throw new InvalidRecordError(p, `longer than ${opts.max}`);
  if (opts.pattern && !opts.pattern.test(v)) throw new InvalidRecordError(p, 'bad format');
  return v;
}
function int(o: Obj, k: string, path: string, min: number): number {
  const v = o[k];
  if (!Number.isSafeInteger(v) || (v as number) < min) throw new InvalidRecordError(`${path}.${k}`, `expected an integer >= ${min}`);
  return v as number;
}
function oneOf<T extends string>(o: Obj, k: string, path: string, allowed: readonly T[]): T {
  const v = o[k];
  if (!allowed.includes(v as T)) throw new InvalidRecordError(`${path}.${k}`, `expected one of ${allowed.join(', ')}`);
  return v as T;
}
function optional<T>(o: Obj, k: string, read: () => T): T | undefined {
  return o[k] === undefined ? undefined : read();
}

export function parseAnchor(v: unknown, path = 'anchor'): Anchor {
  const o = obj(v, path);
  const scope = oneOf(o, 'scope', path, ['section', 'page'] as const);
  const key = str(o, 'key', path, { empty: true, max: 2000 });
  if (scope === 'section' && !key) throw new InvalidRecordError(`${path}.key`, 'a section anchor needs a key');
  if (scope === 'page' && key) throw new InvalidRecordError(`${path}.key`, 'a page anchor has no key');
  const anchor: Anchor = {
    scope,
    key,
    occurrence: int(o, 'occurrence', path, 1),
    hash: str(o, 'hash', path, { pattern: HEX64 }),
    excerpt: str(o, 'excerpt', path, { empty: true, max: EXCERPT_LIMIT }),
  };
  const strictHash = optional(o, 'strictHash', () => str(o, 'strictHash', path, { pattern: HEX64 }));
  if (strictHash !== undefined) anchor.strictHash = strictHash;
  return anchor;
}

function parseSource(v: unknown, path: string): SourceAnchor {
  const o = obj(v, path);
  oneOf(o, 'kind', path, ['confluence-page'] as const);
  return {
    kind: 'confluence-page',
    pageId: str(o, 'pageId', path, { pattern: PAGE_ID }),
    pageVersion: int(o, 'pageVersion', path, 1),
    anchor: parseAnchor(o['anchor'], `${path}.anchor`),
  };
}

function parseDiff(v: unknown, path: string): ExcerptDiff {
  const o = obj(v, path);
  const ops = o['ops'];
  if (!Array.isArray(ops)) throw new InvalidRecordError(`${path}.ops`, 'expected an array');
  if (typeof o['identical'] !== 'boolean' || typeof o['truncated'] !== 'boolean') throw new InvalidRecordError(path, 'expected boolean flags');
  return {
    ops: ops.map((op, i) => {
      const p = `${path}.ops[${i}]`;
      const x = obj(op, p);
      return { op: oneOf(x, 'op', p, ['equal', 'insert', 'delete'] as const), text: str(x, 'text', p, { empty: true }) };
    }),
    identical: o['identical'],
    truncated: o['truncated'],
  };
}

function parseCandidate(v: unknown, path: string): Candidate {
  const o = obj(v, path);
  if (typeof o['suggestion'] !== 'boolean') throw new InvalidRecordError(`${path}.suggestion`, 'expected a boolean');
  return {
    key: str(o, 'key', path, { empty: true, max: 2000 }),
    occurrence: int(o, 'occurrence', path, 1),
    hash: str(o, 'hash', path, { pattern: HEX64 }),
    strictHash: str(o, 'strictHash', path, { pattern: HEX64 }),
    excerpt: str(o, 'excerpt', path, { empty: true, max: EXCERPT_LIMIT }),
    suggestion: o['suggestion'],
  };
}

function parsePending(v: unknown, path: string): PendingChange {
  const o = obj(v, path);
  const pending: PendingChange = {
    reason: oneOf(o, 'reason', path, CHANGE_REASONS),
    observedVersion: int(o, 'observedVersion', path, 1),
    diff: parseDiff(o['diff'], `${path}.diff`),
  };
  const candidate = optional(o, 'candidate', () => parseCandidate(o['candidate'], `${path}.candidate`));
  if (candidate) pending.candidate = candidate;
  return pending;
}

function parseResolution(v: unknown, path: string): Resolution {
  const o = obj(v, path);
  const kind = oneOf(o, 'kind', path, RESOLUTION_KINDS);
  const at = str(o, 'at', path);
  if (!isTimestamp(at)) throw new InvalidRecordError(`${path}.at`, 'expected an ISO timestamp');
  const r: Resolution = { kind, at, by: str(o, 'by', path, { pattern: ACCOUNT_ID }) };
  const supersededBy = optional(o, 'supersededBy', () => str(o, 'supersededBy', path, { max: 100 }));
  if (supersededBy !== undefined) r.supersededBy = supersededBy;
  if ((kind === 'superseded') !== (supersededBy !== undefined)) {
    throw new InvalidRecordError(`${path}.supersededBy`, 'must be present exactly when kind is superseded');
  }
  return r;
}

export function parseAssumption(v: unknown, path = 'assumption'): Assumption {
  const o = obj(v, path);
  const a: Assumption = {
    id: str(o, 'id', path, { max: 100 }),
    issueId: str(o, 'issueId', path, { pattern: PAGE_ID }),
    text: str(o, 'text', path, { max: 500 }),
    source: parseSource(o['source'], `${path}.source`),
    status: oneOf(o, 'status', path, ASSUMPTION_STATUSES),
    lastObservedVersion: int(o, 'lastObservedVersion', path, 1),
  };
  const pending = optional(o, 'pending', () => parsePending(o['pending'], `${path}.pending`));
  if ((a.status === 'needs-revalidation') !== (pending !== undefined)) {
    throw new InvalidRecordError(`${path}.pending`, 'must be present exactly when status is needs-revalidation');
  }
  if (pending) a.pending = pending;
  const followUp = optional(o, 'followUpIssueKey', () => str(o, 'followUpIssueKey', path, { pattern: /^[A-Z][A-Z0-9_]*-\d+$/ }));
  if (followUp) a.followUpIssueKey = followUp;
  const resolution = optional(o, 'resolution', () => parseResolution(o['resolution'], `${path}.resolution`));
  if (resolution) {
    // Invariants: a resolution closes out an invalidated assumption, and never points at itself.
    if (a.status !== 'invalidated') throw new InvalidRecordError(`${path}.resolution`, 'only an invalidated assumption can be resolved');
    if (resolution.supersededBy === a.id) throw new InvalidRecordError(`${path}.resolution.supersededBy`, 'an assumption cannot supersede itself');
    a.resolution = resolution;
  }
  return a;
}

export function parseContract(v: unknown, path = 'contract'): Contract {
  const o = obj(v, path);
  return { issueId: str(o, 'issueId', path, { pattern: PAGE_ID }), rev: int(o, 'rev', path, 1), updatedAt: str(o, 'updatedAt', path) };
}

function parseActor(v: unknown, path: string): Actor {
  const o = obj(v, path);
  const kind = oneOf(o, 'kind', path, ['user', 'system'] as const);
  return kind === 'system' ? { kind } : { kind, accountId: str(o, 'accountId', path, { max: 128 }) };
}

export function parseAuditEvent(v: unknown, path = 'audit'): AuditEvent {
  const o = obj(v, path);
  const ev: AuditEvent = {
    id: str(o, 'id', path, { max: 200 }),
    issueId: str(o, 'issueId', path, { pattern: PAGE_ID }),
    rev: int(o, 'rev', path, 1),
    at: str(o, 'at', path),
    actor: parseActor(o['actor'], `${path}.actor`),
    action: oneOf(o, 'action', path, AUDIT_ACTIONS),
    assumptionId: str(o, 'assumptionId', path, { max: 100 }),
  };
  for (const k of ['fromVersion', 'toVersion'] as const) {
    const n = optional(o, k, () => int(o, k, path, 1));
    if (n !== undefined) ev[k] = n;
  }
  for (const k of ['fromHash', 'toHash'] as const) {
    const h = optional(o, k, () => str(o, k, path, { pattern: HEX64 }));
    if (h !== undefined) ev[k] = h;
  }
  const reason = optional(o, 'reason', () => str(o, 'reason', path, { max: 1000 }));
  if (reason !== undefined) ev.reason = reason;
  const related = optional(o, 'relatedAssumptionId', () => str(o, 'relatedAssumptionId', path, { max: 100 }));
  if ((related !== undefined) !== (ev.action === 'superseded')) {
    throw new InvalidRecordError(`${path}.relatedAssumptionId`, 'present only on superseded events, and required there');
  }
  if (related !== undefined) ev.relatedAssumptionId = related;
  return ev;
}
