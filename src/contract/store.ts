// Storage boundary for context contracts, plus an in-memory adapter for local tests.
//
// Planned Forge adapter (not built: needs @forge/kvs, which needs approval to install), from
// https://developer.atlassian.com/platform/forge/storage-reference/entities-transactions/ and
// https://developer.atlassian.com/platform/forge/storage-reference/entities-api-query/ :
//  - Entities: `contract` (key issueId, attribute `rev` declared as `integer`: conditions reject
//    `any` attributes with 422), `assumption` (key `${issueId}:${id}`, index `by-page` with
//    partition `pageId`), `audit` (key = event id, index `by-issue` with partition `issueId`).
//  - commit(): one kvs.transact() with set('contract', { conditions: rev equalTo expectedRev }),
//    one set per assumption and per audit event, then execute(). A failed condition fails the
//    whole transaction, which maps to 'stale-revision'.
//  - issuesForPage(): query().index('by-page', { partition: [pageId] }).limit(100).getMany(),
//    following nextCursor; cursors are not persisted.
// UNVERIFIED on a live store (check first in Milestone 3 live work):
//  - how a conditional set behaves when the contract key does not exist yet (the create path);
//  - that a numeric equalTo condition on `rev` behaves as documented.
import type { Assumption, AuditEvent, Change, ContractSnapshot } from './model';
import { parseAssumption, parseAuditEvent, parseContract, InvalidRecordError } from './validate';

export interface PageAssumptions { assumptions: Assumption[]; unreadable: string[]; nextCursor?: string }

/** Parses the rows of one page-index window. Shared by every adapter. */
export function parsePageRows(pageId: string, rows: readonly { key: string; issueId: unknown; json: unknown }[]): Omit<PageAssumptions, 'nextCursor'> {
  const assumptions: Assumption[] = [];
  const unreadable: string[] = [];
  for (const row of rows) {
    try {
      const a = parseAssumption(JSON.parse(row.json as string));
      if (a.issueId !== row.issueId || a.source.pageId !== pageId) throw new InvalidRecordError(`assumption/${row.key}`, 'does not match its index');
      assumptions.push(a);
    } catch (err) {
      if (!(err instanceof InvalidRecordError || err instanceof SyntaxError)) throw err;
      if (typeof row.issueId === 'string') unreadable.push(row.issueId);
    }
  }
  return { assumptions, unreadable };
}

export interface ContractStore {
  get(issueId: string): Promise<ContractSnapshot | null>;
  /** Issues with an assumption on this page. One page of results; follow nextCursor until absent. May repeat an issue. */
  issuesForPage(pageId: string, cursor?: string): Promise<{ issueIds: string[]; nextCursor?: string }>;
  /**
   * The assumptions anchored on one page, one window, parsed. NOT authorized: callers must pass the issue ids through a Jira
   * permission gate before using anything. A record that cannot be read is named by issue id instead of failing the window.
   */
  assumptionsForPage(pageId: string, cursor?: string): Promise<PageAssumptions>;
  /** Atomic: everything is written only if the stored revision still equals change.expectedRev. */
  /** Every page id with an anchored assumption, for the scheduled reconcile. Paged like issuesForPage; may repeat a page. */
  anchoredPages(cursor?: string): Promise<{ pageIds: string[]; nextCursor?: string }>;
  commit(change: Change): Promise<'committed' | 'stale-revision'>;
  /**
   * Installation-wide, NOT authorized: one window of the assumption issueId index. Returns the distinct issue ids seen and how many
   * rows were read. Callers must pass the ids through a Jira permission gate before using them. May repeat an issue across windows.
   */
  scanIssues(cursor?: string): Promise<{ issueIds: string[]; rows: number; nextCursor?: string }>;
  /** Every assumption of one issue (no contract read). */
  assumptionsOf(issueId: string): Promise<Assumption[]>;
  audit(issueId: string): Promise<AuditEvent[]>;
  /** Records the time of the last check of a page whose result was fully applied. Not part of a contract revision. */
  markChecked(pageId: string, at: string): Promise<void>;
  /** Last check time per page; pages never checked (or with an unreadable record) are absent. */
  checkedAt(pageIds: string[]): Promise<Map<string, string>>;
}

// Moved to model.ts so the record validators can use it without importing the store.
export { isTimestamp } from './model';

export class StorageLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageLimitError';
  }
}

/** Documented limits: https://developer.atlassian.com/platform/forge/limits-kvs-ce/ */
export const MAX_TRANSACTION_OPS = 25;
const KEY_PATTERN = /^(?!\s+$)[a-zA-Z0-9:._\s\-#]+$/;
const MAX_KEY_LENGTH = 500;

export const contractKey = (issueId: string) => issueId;
export const assumptionKey = (issueId: string, id: string) => `${issueId}:${id}`;

/** Checks a change against the transaction limits and the read-side validators. Shared by every adapter. */
export function validateChange(change: Change): void {
  const ops = 1 + change.assumptions.length + change.audit.length;
  if (ops > MAX_TRANSACTION_OPS) throw new StorageLimitError(`transaction has ${ops} operations, limit ${MAX_TRANSACTION_OPS}`);
  if (change.contract.issueId !== change.issueId || change.contract.rev !== change.expectedRev + 1) {
    throw new StorageLimitError('contract revision must be expectedRev + 1 for the same issue');
  }
  const keys = [
    `contract/${contractKey(change.issueId)}`,
    ...change.assumptions.map((a) => `assumption/${assumptionKey(a.issueId, a.id)}`),
    ...change.audit.map((e) => `audit/${e.id}`),
  ];
  for (const k of keys) {
    const key = k.slice(k.indexOf('/') + 1);
    if (!KEY_PATTERN.test(key) || key.length > MAX_KEY_LENGTH) throw new StorageLimitError(`invalid storage key: ${key}`);
  }
  if (new Set(keys).size !== keys.length) throw new StorageLimitError('a key appears twice in one transaction');
  if (change.assumptions.some((a) => a.issueId !== change.issueId) || change.audit.some((e) => e.issueId !== change.issueId || e.rev !== change.contract.rev)) {
    throw new StorageLimitError('every record in a change must belong to the same issue and revision');
  }
  // Never write what could not be read back.
  parseContract(change.contract);
  change.assumptions.forEach((a) => parseAssumption(a));
  change.audit.forEach((e) => parseAuditEvent(e));
}

type EntityName = 'contract' | 'assumption' | 'audit';

/**
 * In-memory adapter. Records are stored as JSON text and validated on read, like data coming
 * back from Forge storage. Local tests only: it does not verify Forge storage behavior.
 */
export class MemoryContractStore implements ContractStore {
  private readonly data = new Map<EntityName, Map<string, string>>([['contract', new Map()], ['assumption', new Map()], ['audit', new Map()]]);
  private readonly pageSize: number;
  private readonly checks = new Map<string, string>();

  constructor(options: { pageSize?: number } = {}) {
    this.pageSize = options.pageSize ?? 100;
  }

  async markChecked(pageId: string, at: string): Promise<void> {
    this.checks.set(pageId, at);
  }

  async checkedAt(pageIds: string[]): Promise<Map<string, string>> {
    return new Map(pageIds.flatMap((id) => { const at = this.checks.get(id); return at === undefined ? [] : [[id, at] as const]; }));
  }

  /** Test hook: put raw text under a key, to simulate corrupted storage. */
  writeRaw(entity: EntityName, key: string, json: string): void {
    this.data.get(entity)!.set(key, json);
  }

  private read(entity: EntityName, key: string, json: string): unknown {
    try {
      return JSON.parse(json);
    } catch {
      throw new InvalidRecordError(`${entity}/${key}`, 'not valid JSON');
    }
  }

  async get(issueId: string): Promise<ContractSnapshot | null> {
    const raw = this.data.get('contract')!.get(contractKey(issueId));
    if (raw === undefined) return null;
    const contract = parseContract(this.read('contract', issueId, raw));
    const assumptions = [...this.data.get('assumption')!]
      .filter(([key]) => key.startsWith(`${issueId}:`))
      .map(([key, json]) => parseAssumption(this.read('assumption', key, json)));
    return { contract, assumptions };
  }

  /** Reads only the indexed fields (like a CES index query), so one corrupted record cannot hide the others. */
  private indexed(): { key: string; issueId: string; pageId: string; json: string }[] {
    const out: { key: string; issueId: string; pageId: string; json: string }[] = [];
    for (const [key, json] of this.data.get('assumption')!) {
      let rec: { issueId?: unknown; source?: { pageId?: unknown } };
      try { rec = JSON.parse(json); } catch { continue; }
      if (typeof rec?.source?.pageId === 'string' && typeof rec.issueId === 'string') out.push({ key, issueId: rec.issueId, pageId: rec.source.pageId, json });
    }
    return out;
  }

  private paged<T>(items: T[], cursor?: string): { items: T[]; nextCursor?: string } {
    const start = cursor === undefined ? 0 : Number(cursor);
    const end = start + this.pageSize;
    return end < items.length ? { items: items.slice(start, end), nextCursor: String(end) } : { items: items.slice(start) };
  }

  async issuesForPage(pageId: string, cursor?: string): Promise<{ issueIds: string[]; nextCursor?: string }> {
    const { items, nextCursor } = this.paged(this.indexed().filter((r) => r.pageId === pageId).map((r) => r.issueId), cursor);
    return nextCursor === undefined ? { issueIds: items } : { issueIds: items, nextCursor };
  }

  async assumptionsForPage(pageId: string, cursor?: string): Promise<PageAssumptions> {
    const { items, nextCursor } = this.paged(this.indexed().filter((r) => r.pageId === pageId), cursor);
    const found = parsePageRows(pageId, items);
    return nextCursor === undefined ? found : { ...found, nextCursor };
  }

  async anchoredPages(cursor?: string): Promise<{ pageIds: string[]; nextCursor?: string }> {
    const { items, nextCursor } = this.paged(this.indexed().map((r) => r.pageId), cursor);
    return nextCursor === undefined ? { pageIds: items } : { pageIds: items, nextCursor };
  }

  async commit(change: Change): Promise<'committed' | 'stale-revision'> {
    validateChange(change);
    // The condition: stored rev must equal expectedRev (a missing contract counts as rev 0).
    const raw = this.data.get('contract')!.get(contractKey(change.issueId));
    const storedRev = raw === undefined ? 0 : parseContract(this.read('contract', change.issueId, raw)).rev;
    if (storedRev !== change.expectedRev) return 'stale-revision';
    // Synchronous from here on, so the write is all-or-nothing in this single-threaded adapter.
    this.data.get('contract')!.set(contractKey(change.issueId), JSON.stringify(change.contract));
    for (const a of change.assumptions) this.data.get('assumption')!.set(assumptionKey(a.issueId, a.id), JSON.stringify(a));
    for (const e of change.audit) this.data.get('audit')!.set(e.id, JSON.stringify(e));
    return 'committed';
  }

  async scanIssues(cursor?: string): Promise<{ issueIds: string[]; rows: number; nextCursor?: string }> {
    const { items, nextCursor } = this.paged(this.indexed().map((r) => r.issueId), cursor);
    const issueIds = [...new Set(items)];
    return nextCursor === undefined ? { issueIds, rows: items.length } : { issueIds, rows: items.length, nextCursor };
  }

  async assumptionsOf(issueId: string): Promise<Assumption[]> {
    return [...this.data.get('assumption')!]
      .filter(([key]) => key.startsWith(`${issueId}:`))
      .map(([key, json]) => parseAssumption(this.read('assumption', key, json)));
  }

  async audit(issueId: string): Promise<AuditEvent[]> {
    return [...this.data.get('audit')!]
      .filter(([key]) => key.startsWith(`${issueId}:`))
      .map(([key, json]) => parseAuditEvent(this.read('audit', key, json)))
      .sort((a, b) => a.rev - b.rev || a.id.localeCompare(b.id, 'en', { numeric: true }));
  }
}
