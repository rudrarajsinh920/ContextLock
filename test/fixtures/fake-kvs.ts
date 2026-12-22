// In-memory stand-in for the @forge/kvs client: indexes, where(equalTo), cursors and transactions. Local tests only.
import type { KvsClient } from '../../src/forge/store.ts';

type Row = Record<string, unknown>;
type Clause = { property?: PropertyKey; condition: string; values: unknown[] };

export class FakeKvs implements KvsClient {
  readonly data = new Map<string, Map<string, Row>>();
  /** A cursor the fake does not recognise throws, like a malformed cursor would against the real API (UNVERIFIED live). */
  private table(name: string) { if (!this.data.has(name)) this.data.set(name, new Map()); return this.data.get(name)!; }

  entity<T>(name: string) {
    const table = this.table(name);
    return {
      get: async (key: string) => {
        const v = table.get(key);
        return v as T | undefined;
      },
      query: () => ({
        index: (index: string, opts?: { partition?: unknown[] }) => {
          let where: Clause | undefined; let cursor = 0; let limit = 10;
          const q = {
            where(c: Clause) { where = c; return q; },
            cursor: (c: string) => { if (!/^\d+$/.test(c)) throw new Error('invalid cursor'); cursor = Number(c); return q; },
            limit(n: number) { limit = n; return q; },
            getMany: async () => {
              const attr = index === 'by-issue' ? 'issueId' : index;
              const sortBy = index === 'by-issue' ? 'rev' : attr;
              const rows = [...table].filter(([, v]) => (opts?.partition ? v[attr] === opts.partition[0] : true) && (where ? v[attr] === where.values[0] : true))
                .sort(([ka, a], [kb, b]) => String(a[sortBy]).localeCompare(String(b[sortBy]), 'en', { numeric: true }) || ka.localeCompare(kb));
              const page = rows.slice(cursor, cursor + limit).map(([key, value]) => ({ key, value: value as T }));
              return cursor + limit < rows.length ? { results: page, nextCursor: String(cursor + limit) } : { results: page };
            },
          };
          return q;
        },
      }),
    };
  }

  transact() {
    const ops: { key: string; value: Row; entityName: string }[] = [];
    const tx = {
      set: (key: string, value: unknown, entity?: { entityName: string }) => { ops.push({ key, value: value as Row, entityName: entity!.entityName }); return tx; },
      execute: async () => { for (const op of ops) this.table(op.entityName).set(op.key, op.value); },
    };
    return tx;
  }
}

