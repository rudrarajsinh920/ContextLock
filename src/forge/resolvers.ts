// Resolver functions for the Jira issue panel. Security boundary:
//  - the issue and the acting user come only from the Forge invocation context, never the payload;
//  - every payload field is type- and size-checked, anything else is 'bad-request';
//  - responses carry fixed error codes only. Unexpected exceptions become 'internal-error' and only
//    the error class name is logged, so page text or stack details never reach the browser or logs.
// Permission checks stay in the service: the panel button being visible only to editors is
// presentation, not authorization.
import {
  captureAssumption, getAuditView, getPanelView, listSections, reanchorAssumption, resolveAssumption, revalidateAssumption, type Deps,
} from '../contract/service';
import { getBlastRadius, parseBlastRequest } from '../contract/blast';
import { getGraph, parseFocus } from '../contract/graph';
import { getDashboard, getHome, MAX_CURSOR_LENGTH, parseFilters, type DashboardDeps } from '../contract/dashboard';

export interface ResolverRequest { payload: unknown; context: unknown }

export class BadRequest extends Error {}

/** Gives Home and Dashboard the same `{ ok, value }` reply shape as every other resolver. */
function wrap<T extends { ok: true }, E extends { ok: false }>(r: T | E): { ok: true; value: Omit<T, 'ok'> } | E {
  if (!r.ok) return r;
  const { ok: _ok, ...value } = r as T;
  return { ok: true, value };
}

/** Same error mapping as the issue-panel resolvers: fixed codes only, class name only in the log. */
async function guard<R>(fn: () => Promise<R>): Promise<R | { ok: false; error: 'bad-request' | 'internal-error' }> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BadRequest) return { ok: false, error: 'bad-request' } as const;
    console.error('contextlock resolver failed:', err instanceof Error ? err.name : typeof err);
    return { ok: false, error: 'internal-error' } as const;
  }
}

const ISSUE_ID = /^\d{1,20}$/;
const PAGE_ID = /^\d{1,20}$/;
export const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new BadRequest();
  return v as Obj;
};
export function str(o: Obj, k: string, max: number, pattern?: RegExp): string {
  const v = o[k];
  if (typeof v !== 'string' || v.length > max || (pattern && !pattern.test(v))) throw new BadRequest();
  return v;
}
const optStr = (o: Obj, k: string, max: number, pattern?: RegExp) => (o[k] === undefined ? undefined : str(o, k, max, pattern));
function int(o: Obj, k: string, min: number): number {
  const v = o[k];
  if (!Number.isSafeInteger(v) || (v as number) < min) throw new BadRequest();
  return v as number;
}
const optInt = (o: Obj, k: string, min: number) => (o[k] === undefined ? undefined : int(o, k, min));

/** Issue id and account id from the Forge context of a jira:issuePanel invocation. */
function identity(context: unknown): { issueId: string; accountId: string } {
  const c = obj(context);
  const issue = obj(obj(c['extension'])['issue']);
  return { issueId: str(issue, 'id', 20, ISSUE_ID), accountId: str(c, 'accountId', 128, ACCOUNT_ID) };
}

/**
 * The acting user from the Forge context of a jira:globalPage invocation. There is no issue in this context, and the
 * payload is never consulted for who is calling: Home and Dashboard act only as this account.
 */
function accountOnly(context: unknown): { accountId: string } {
  return { accountId: str(obj(context), 'accountId', 128, ACCOUNT_ID) };
}

// Field limits sit a little above the domain limits, which the lifecycle enforces with specific codes.
const TEXT = 2000;
const KEY = 2000;

export function resolverHandlers(makeDeps: () => Deps, makeDashboardDeps?: () => DashboardDeps) {
  const run = <R>(fn: (deps: Deps, who: { issueId: string; accountId: string }, payload: Obj) => Promise<R>) =>
    async ({ payload, context }: ResolverRequest): Promise<R | { ok: false; error: 'bad-request' | 'internal-error' }> => {
      try {
        return await fn(makeDeps(), identity(context), payload === undefined ? {} : obj(payload));
      } catch (err) {
        if (err instanceof BadRequest) return { ok: false, error: 'bad-request' } as const;
        console.error('contextlock resolver failed:', err instanceof Error ? err.name : typeof err);
        return { ok: false, error: 'internal-error' } as const;
      }
    };

  // Home and Dashboard exist only when the caller supplies deps with the Jira search port.
  const global = makeDashboardDeps === undefined ? {} : {
    getHome: async ({ context }: ResolverRequest) => guard(async () => { accountOnly(context); return wrap(await getHome(makeDashboardDeps())); }),
    getDashboard: async ({ payload, context }: ResolverRequest) => guard(async () => {
      const { accountId } = accountOnly(context);
      const p = payload === undefined ? {} : obj(payload);
      const filters = parseFilters({ project: p['project'], contract: p['contract'], jiraStatus: p['jiraStatus'], stale: p['stale'], key: p['key'] });
      if (filters === null) throw new BadRequest();
      const cursor = optStr(p, 'cursor', MAX_CURSOR_LENGTH);
      return wrap(await getDashboard(makeDashboardDeps(), { accountId, filters, ...(cursor !== undefined ? { cursor } : {}) }));
    }),
    // Read-only. Exactly one of issueKey or pageId; the graph code authorizes the issue or page itself, on every call.
    getGraph: async ({ payload, context }: ResolverRequest) => guard(async () => {
      accountOnly(context);
      const p = obj(payload);
      const focus = parseFocus({ issueKey: p['issueKey'], pageId: p['pageId'] });
      if (focus === null) throw new BadRequest();
      return wrap(await getGraph(makeDashboardDeps(), focus));
    }),
    // Read-only. One section of one page; the page and every issue are authorized on every call.
    getBlastRadius: async ({ payload, context }: ResolverRequest) => guard(async () => {
      accountOnly(context);
      const p = obj(payload);
      const request = parseBlastRequest({ pageId: p['pageId'], scope: p['scope'], sectionKey: p['sectionKey'], occurrence: p['occurrence'] });
      if (request === null) throw new BadRequest();
      return wrap(await getBlastRadius(makeDashboardDeps(), request));
    }),
  };

  return {
    ...global,
    getPanel: run((deps, who) => getPanelView(deps, who.issueId)),
    getHistory: run((deps, who) => getAuditView(deps, who.issueId)),
    listSections: run((deps, who, p) => listSections(deps, { issueId: who.issueId, pageRef: str(p, 'pageRef', 2000) })),
    addAssumption: run((deps, who, p) => captureAssumption(deps, {
      ...who, expectedRev: int(p, 'expectedRev', 0), text: str(p, 'text', TEXT), pageId: str(p, 'pageId', 20, PAGE_ID),
      ...optional({ sectionKey: optStr(p, 'sectionKey', KEY), occurrence: optInt(p, 'occurrence', 1) }),
    })),
    revalidate: run((deps, who, p) => {
      const decision = str(p, 'decision', 20);
      if (decision !== 'still-valid' && decision !== 'invalidated') throw new BadRequest();
      return revalidateAssumption(deps, {
        ...who, expectedRev: int(p, 'expectedRev', 1), assumptionId: str(p, 'assumptionId', 100), decision, reason: str(p, 'reason', TEXT),
        ...optional({ followUpIssueKey: optStr(p, 'followUpIssueKey', 100), evidenceId: optStr(p, 'evidenceId', 128) }),
      });
    }),
    resolve: run((deps, who, p) => {
      const kind = str(p, 'kind', 20);
      if (kind !== 'superseded' && kind !== 'retired') throw new BadRequest();
      const supersededBy = optStr(p, 'supersededBy', 100);
      // The target is required for superseded and forbidden for retired; the lifecycle re-checks it against the contract.
      if ((kind === 'superseded') !== (supersededBy !== undefined)) throw new BadRequest();
      return resolveAssumption(deps, {
        ...who, expectedRev: int(p, 'expectedRev', 1), assumptionId: str(p, 'assumptionId', 100), kind, reason: str(p, 'reason', TEXT),
        ...optional({ supersededBy }),
      });
    }),
    reanchor: run((deps, who, p) => reanchorAssumption(deps, {
      ...who, expectedRev: int(p, 'expectedRev', 1), assumptionId: str(p, 'assumptionId', 100), pageId: str(p, 'pageId', 20, PAGE_ID),
      reason: str(p, 'reason', TEXT), ...optional({ sectionKey: optStr(p, 'sectionKey', KEY), occurrence: optInt(p, 'occurrence', 1) }),
    })),
  };
}

/** Drops undefined fields, so optional inputs stay absent rather than explicitly undefined. */
function optional<T extends Obj>(o: T): Partial<{ [K in keyof T]: Exclude<T[K], undefined> }> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<{ [K in keyof T]: Exclude<T[K], undefined> }>;
}
