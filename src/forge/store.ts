// ContractStore on the Forge Custom Entity Store (@forge/kvs). Entities and indexes are declared in
// manifest.yml; keep both in step.
//
// Each record is stored as JSON text in `json` and validated on read, next to the few attributes
// that need an index or a condition: nested objects would need the `any` type, which can be
// neither indexed nor used in a transaction condition (422).
//
// commit() is one kvs.transact(): a conditional set of the contract (rev NOT_EXISTS for a new
// contract, rev EQUAL_TO expectedRev otherwise), then every assumption and audit event. Forge does
// not document the error a failed condition throws, so after any failure the stored revision is
// re-read: our own contract already stored means the write landed with a lost acknowledgement
// ('committed'); a moved revision is 'stale-revision'; anything else is rethrown.
// UNVERIFIED live: NOT_EXISTS on a missing key, and integer EQUAL_TO on `rev`.
import { Filter, FilterConditions, WhereConditions } from '@forge/kvs';
import type { Assumption, AuditEvent, Change, ContractSnapshot } from '../contract/model';
import { assumptionKey, contractKey, isTimestamp, parsePageRows, validateChange, type ContractStore, type PageAssumptions } from '../contract/store';
import { InvalidRecordError, parseAssumption, parseAuditEvent, parseContract } from '../contract/validate';

type WhereClause = ReturnType<typeof WhereConditions.equalTo>;

interface KvsQuery<T> {
  where(clause: WhereClause): KvsQuery<T>;
  cursor(cursor: string): KvsQuery<T>;
  limit(limit: number): KvsQuery<T>;
  getMany(): Promise<{ results: { key: string; value: T }[]; nextCursor?: string }>;
}

/** The part of the @forge/kvs client this adapter uses. The real `kvs` export satisfies it. */
export interface KvsClient {
  entity<T>(name: string): {
    get(key: string): Promise<T | undefined>;
    query(): { index(name: string, options?: { partition?: unknown[] }): KvsQuery<T> };
  };
  transact(): {
    set<T>(key: string, value: T, entity?: { entityName: string; conditions?: ReturnType<Filter<T>['and']> }): unknown;
    execute(): Promise<void>;
  };
}

interface ContractRow { rev: number; json: string }
interface AssumptionRow { issueId: string; pageId: string; json: string }
interface AuditRow { issueId: string; rev: number; json: string }
/** Keyed by page id. Kept apart from the contract so a routine check never creates a contract revision. */
interface SourceRow { checkedAt: string }

/** Query page size: the documented maximum. */
const MAX_PAGE = 100;

function decode(json: unknown, path: string): unknown {
  if (typeof json !== 'string') throw new InvalidRecordError(path, 'missing json attribute');
  try {
    return JSON.parse(json);
  } catch {
    throw new InvalidRecordError(path, 'not valid JSON');
  }
}

export class EntityContractStore implements ContractStore {
  private readonly kvs: KvsClient;
  private readonly pageSize: number;

  constructor(kvs: KvsClient, options: { pageSize?: number } = {}) {
    this.kvs = kvs;
    this.pageSize = options.pageSize ?? MAX_PAGE;
  }

  private async all<T>(query: () => KvsQuery<T>): Promise<{ key: string; value: T }[]> {
    const out: { key: string; value: T }[] = [];
    let cursor: string | undefined;
    do {
      const q = query().limit(MAX_PAGE);
      const page = await (cursor === undefined ? q : q.cursor(cursor)).getMany();
      out.push(...page.results);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return out;
  }

  async get(issueId: string): Promise<ContractSnapshot | null> {
    const row = await this.kvs.entity<ContractRow>('contract').get(contractKey(issueId));
    if (row === undefined) return null;
    const contract = parseContract(decode(row.json, `contract/${issueId}`));
    return { contract, assumptions: await this.assumptionsOf(issueId) };
  }

  async assumptionsOf(issueId: string): Promise<Assumption[]> {
    const rows = await this.all(() => this.kvs.entity<AssumptionRow>('assumption').query().index('issueId').where(WhereConditions.equalTo(issueId)));
    return rows.map(({ key, value }) => {
      const a = parseAssumption(decode(value.json, `assumption/${key}`));
      if (a.issueId !== issueId) throw new InvalidRecordError(`assumption/${key}`, 'belongs to another issue');
      return a;
    });
  }

  async scanIssues(cursor?: string): Promise<{ issueIds: string[]; rows: number; nextCursor?: string }> {
    const q = this.kvs.entity<AssumptionRow>('assumption').query().index('issueId').limit(this.pageSize);
    const page = await (cursor === undefined ? q : q.cursor(cursor)).getMany();
    const issueIds = [...new Set(page.results.map((r) => r.value.issueId).filter((id): id is string => typeof id === 'string'))];
    return page.nextCursor === undefined ? { issueIds, rows: page.results.length } : { issueIds, rows: page.results.length, nextCursor: page.nextCursor };
  }

  async issuesForPage(pageId: string, cursor?: string): Promise<{ issueIds: string[]; nextCursor?: string }> {
    const q = this.kvs.entity<AssumptionRow>('assumption').query().index('pageId').where(WhereConditions.equalTo(pageId)).limit(this.pageSize);
    const page = await (cursor === undefined ? q : q.cursor(cursor)).getMany();
    const issueIds = page.results.map((r) => r.value.issueId).filter((id) => typeof id === 'string');
    return page.nextCursor === undefined ? { issueIds } : { issueIds, nextCursor: page.nextCursor };
  }

  async assumptionsForPage(pageId: string, cursor?: string): Promise<PageAssumptions> {
    const q = this.kvs.entity<AssumptionRow>('assumption').query().index('pageId').where(WhereConditions.equalTo(pageId)).limit(this.pageSize);
    const page = await (cursor === undefined ? q : q.cursor(cursor)).getMany();
    const found = parsePageRows(pageId, page.results.map(({ key, value }) => ({ key, issueId: value.issueId, json: value.json })));
    return page.nextCursor === undefined ? found : { ...found, nextCursor: page.nextCursor };
  }

  async anchoredPages(cursor?: string): Promise<{ pageIds: string[]; nextCursor?: string }> {
    const q = this.kvs.entity<AssumptionRow>('assumption').query().index('pageId').limit(this.pageSize);
    const page = await (cursor === undefined ? q : q.cursor(cursor)).getMany();
    const pageIds = page.results.map((r) => r.value.pageId).filter((id) => typeof id === 'string');
    return page.nextCursor === undefined ? { pageIds } : { pageIds, nextCursor: page.nextCursor };
  }

  async commit(change: Change): Promise<'committed' | 'stale-revision'> {
    validateChange(change);
    const revCondition = change.expectedRev === 0
      ? new Filter<ContractRow>().and('rev', FilterConditions.notExists())
      : new Filter<ContractRow>().and('rev', FilterConditions.equalTo(change.expectedRev));
    const tx = this.kvs.transact();
    tx.set<ContractRow>(contractKey(change.issueId), { rev: change.contract.rev, json: JSON.stringify(change.contract) },
      { entityName: 'contract', conditions: revCondition });
    for (const a of change.assumptions) {
      tx.set<AssumptionRow>(assumptionKey(a.issueId, a.id), { issueId: a.issueId, pageId: a.source.pageId, json: JSON.stringify(a) }, { entityName: 'assumption' });
    }
    for (const e of change.audit) {
      tx.set<AuditRow>(e.id, { issueId: e.issueId, rev: e.rev, json: JSON.stringify(e) }, { entityName: 'audit' });
    }
    try {
      await tx.execute();
      return 'committed';
    } catch (err) {
      let row: ContractRow | undefined;
      let firstEvent: AuditRow | undefined;
      try {
        row = await this.kvs.entity<ContractRow>('contract').get(contractKey(change.issueId));
        firstEvent = change.audit[0] && await this.kvs.entity<AuditRow>('audit').get(change.audit[0].id);
      } catch {
        throw err; // keep the original cause
      }
      // The write may have landed with its acknowledgement lost: our contract and audit event are stored.
      // A replay of the identical change also lands here, which is correct: the stored state is that change.
      if (row?.json === JSON.stringify(change.contract) && firstEvent?.json === JSON.stringify(change.audit[0])) return 'committed';
      if ((row === undefined ? 0 : row.rev) !== change.expectedRev) return 'stale-revision';
      throw err;
    }
  }

  async markChecked(pageId: string, at: string): Promise<void> {
    const tx = this.kvs.transact();
    tx.set<SourceRow>(pageId, { checkedAt: at }, { entityName: 'source' });
    await tx.execute();
  }

  async checkedAt(pageIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(pageIds)];
    const rows = await Promise.all(ids.map((id) => this.kvs.entity<SourceRow>('source').get(id)));
    return new Map(ids.flatMap((id, i) => { const at = rows[i]?.checkedAt; return isTimestamp(at) ? [[id, at] as const] : []; }));
  }

  async audit(issueId: string): Promise<AuditEvent[]> {
    const rows = await this.all(() => this.kvs.entity<AuditRow>('audit').query().index('by-issue', { partition: [issueId] }));
    return rows
      .map(({ key, value }) => parseAuditEvent(decode(value.json, `audit/${key}`)))
      .filter((e) => e.issueId === issueId)
      .sort((a, b) => a.rev - b.rev || a.id.localeCompare(b.id, 'en', { numeric: true }));
  }
}
