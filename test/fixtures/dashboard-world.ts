// Synthetic world for the Home/Dashboard tests: eight authorized-or-hidden issues, one orphan, four user profiles.
// Every secret string starts with SECRET- so one regex can prove nothing leaked into a response.
import { capture } from '../../src/anchoring/anchor.ts';
import { addAssumption, applyObservation, emptySnapshot, evidenceIdOf, resolve, revalidate } from '../../src/contract/lifecycle.ts';
import type { Assumption, Change, ContractSnapshot } from '../../src/contract/model.ts';
import { MemoryContractStore, type ContractStore } from '../../src/contract/store.ts';
import type { DashboardDeps } from '../../src/contract/dashboard.ts';
import type { IssueSearch, IssueSummary, JiraSearchPort } from '../../src/integration/ports.ts';

export const NOW = '2026-12-13T10:00:00.000Z';
const STALE = '2026-12-13T05:00:00.000Z'; // 5 h old: past the 3 h rule
export const RESTRICTED_PAGE = '103';
export const SECRETS = /SECRET-/;

export interface Profile { name: string; accountId: string; browse: (project: string) => boolean; readable: (page: string) => boolean; canEdit: boolean }
export const EDITOR: Profile = { name: 'Editor', accountId: 'acc-editor', browse: () => true, readable: () => true, canEdit: true };
export const READER: Profile = { name: 'Reader', accountId: 'acc-reader', browse: (p) => p !== 'HID', readable: (p) => p !== RESTRICTED_PAGE, canEdit: false };
export const RESTRICTED_EDITOR: Profile = { name: 'Restricted Editor', accountId: 'acc-restricted', browse: () => true, readable: (p) => p !== RESTRICTED_PAGE, canEdit: true };
export const OUTSIDER: Profile = { name: 'Outsider', accountId: 'acc-outsider', browse: () => false, readable: () => false, canEdit: false };
export const PROFILES = [EDITOR, READER, RESTRICTED_EDITOR, OUTSIDER];

export const JIRA: IssueSummary[] = [
  { id: '10001', key: 'PAY-1', summary: 'Refund window', project: 'PAY', jiraStatus: 'In Progress' },
  { id: '10002', key: 'PAY-2', summary: 'Ledger export', project: 'PAY', jiraStatus: 'To Do' },
  { id: '10003', key: 'PAY-3', summary: 'Fee schedule', project: 'PAY', jiraStatus: 'In Progress' },
  { id: '10004', key: 'PAY-4', summary: 'Tax rules', project: 'PAY', jiraStatus: 'To Do' },
  { id: '10005', key: 'PAY-5', summary: 'Old rate limit', project: 'PAY', jiraStatus: 'Done' },
  { id: '10006', key: 'HID-1', summary: 'SECRET-ISSUE-SUMMARY', project: 'HID', jiraStatus: 'To Do' },
  { id: '10007', key: 'PAY-7', summary: 'Never-checked source', project: 'PAY', jiraStatus: 'To Do' },
  { id: '10010', key: 'PAY-10', summary: 'Visible invalidation', project: 'PAY', jiraStatus: 'To Do' },
  // Only in the Jira fake: it is in the store only when a test calls seedSupersession.
  { id: '10020', key: 'PAY-20', summary: 'Replaced rule', project: 'PAY', jiraStatus: 'To Do' },
];

const body = (page: string, days: string) => `<h1>Rules</h1><p>Window is ${days} days. ${page === RESTRICTED_PAGE ? 'SECRET-BODY-103' : 'public text'}</p>`;
const user = { kind: 'user', accountId: 'acc-seed' } as const;

async function put(store: ContractStore, change: Change | null): Promise<void> {
  if (change) assertCommitted(await store.commit(change));
}
function assertCommitted(r: string) { if (r !== 'committed') throw new Error(`seed commit failed: ${r}`); }

export async function pin(store: ContractStore, issueId: string, id: string, text: string, page: string, version = 3): Promise<void> {
  const snap = (await store.get(issueId)) ?? emptySnapshot(issueId, NOW);
  const r = addAssumption(snap, { id, text, expectedRev: snap.contract.rev, actor: user,
    source: { kind: 'confluence-page', pageId: page, pageVersion: version, anchor: capture(body(page, '30'), 'rules') } }, NOW);
  if (!r.ok) throw new Error(`seed failed: ${r.error}`);
  await put(store, r.value);
}

export async function decide(store: ContractStore, issueId: string, assumptionId: string, decision: 'still-valid' | 'invalidated', reason: string): Promise<void> {
  const snap = (await store.get(issueId))!;
  const a = snap.assumptions.find((x) => x.id === assumptionId) as Assumption;
  const r = revalidate(snap, { assumptionId, decision, reason, actor: user, expectedRev: snap.contract.rev, ...(evidenceIdOf(a) ? { evidenceId: evidenceIdOf(a)! } : {}) }, NOW);
  if (!r.ok) throw new Error(`seed decision failed: ${r.error}`);
  await put(store, r.value);
}

async function change(store: ContractStore, issueId: string, page: string): Promise<void> {
  const snap = (await store.get(issueId)) as ContractSnapshot;
  await put(store, applyObservation(snap, { kind: 'page', pageId: page, version: 4, status: 'current', body: body(page, '14') }, NOW));
}

/**
 * 10001 needs review (page 101 changed) | 10002 current | 10003 on the restricted page, changed then confirmed by a person
 * 10004 invalidated on the restricted page | 10005 invalidated then retired (resolved only) | 10006 HID, invalidated, secret
 * 10007 source never checked (overdue) | 10010 invalidated on a readable page | 99999 orphan: not a Jira issue.
 */
export const buildWorld = (pageSize = 100) => seedWorld(new MemoryContractStore({ pageSize }));

export async function seedWorld<S extends ContractStore>(store: S): Promise<S> {
  await pin(store, '10001', 'a-1', 'Refund window is 30 days', '100');
  await pin(store, '10001', 'a-2', 'Refunds close at 90 days', '101');
  await pin(store, '10002', 'a-1', 'Ledger export is nightly', '100');
  await pin(store, '10002', 'a-2', 'Ledger is UTC', '102');
  await pin(store, '10003', 'a-1', 'Fees are flat', RESTRICTED_PAGE);
  await pin(store, '10004', 'a-1', 'Tax is inclusive', RESTRICTED_PAGE);
  await pin(store, '10005', 'a-1', 'Rate limit is 10 rps', '100');
  await pin(store, '10006', 'a-1', 'SECRET-ASSUMPTION-HID', '100');
  await pin(store, '10007', 'a-1', 'Source never checked', '104');
  await pin(store, '10010', 'a-1', 'Visible assumption', '100');
  await pin(store, '99999', 'a-1', 'Orphan of a deleted issue', '100');
  await change(store, '10001', '101');
  await change(store, '10003', RESTRICTED_PAGE);
  await decide(store, '10003', 'a-1', 'still-valid', 'SECRET-REASON-confirmed-103');
  await decide(store, '10004', 'a-1', 'invalidated', 'SECRET-REASON-invalid-103');
  await decide(store, '10005', 'a-1', 'invalidated', 'Superseded by new limit');
  const s5 = (await store.get('10005'))!;
  const r5 = resolve(s5, { assumptionId: 'a-1', kind: 'retired', reason: 'Limit removed', actor: user, expectedRev: s5.contract.rev }, NOW);
  if (!r5.ok) throw new Error(`seed resolve failed: ${r5.error}`);
  await put(store, r5.value);
  await decide(store, '10006', 'a-1', 'invalidated', 'SECRET-REASON-hidden-issue');
  await decide(store, '10010', 'a-1', 'invalidated', 'Visible reason');
  for (const p of ['100', '101', '102', RESTRICTED_PAGE]) await store.markChecked(p, NOW);
  await store.markChecked('104', STALE);
  return store;
}

export interface Calls { search: string[]; readable: string[][] }

export interface FakeOptions {
  /** Jira answers 400 for a batch that holds an issue the user cannot browse, instead of silently dropping it. */
  strict?: boolean;
  /** Override the search answer, for failure injection. */
  override?: (jql: string, call: number) => IssueSearch | undefined;
  clock?: () => number;
}

/** The fake Jira parses the generated JQL, so a malformed query fails the test instead of passing silently. */
export function depsFor(store: ContractStore, p: Profile, o: FakeOptions = {}): DashboardDeps & { calls: Calls } {
  const calls: Calls = { search: [], readable: [] };
  const byId = new Map(JIRA.map((i) => [i.id, i]));
  const jira: JiraSearchPort = {
    async getIssue() { return { kind: 'unavailable', httpStatus: 404 }; },
    async searchIssues(jql) {
      calls.search.push(jql);
      const injected = o.override?.(jql, calls.search.length);
      if (injected) return injected;
      const k = /^key = "([A-Z][A-Z0-9_]{1,9}-\d{1,9})"$/.exec(jql);
      if (k) {
        const hit = JIRA.find((i) => i.key === k[1]);
        return hit && p.browse(hit.project) ? { kind: 'ok', issues: [hit] } : { kind: 'rejected', httpStatus: 400 };
      }
      const m = /^id in \((\d+(?:,\d+)*)\)(?: AND project = "([A-Z][A-Z0-9_]+)")?$/.exec(jql);
      if (!m) throw new Error(`malformed JQL reached Jira: ${jql}`);
      const ids = m[1]!.split(',');
      if (ids.some((i) => !byId.has(i))) return { kind: 'rejected', httpStatus: 400 };
      const visible = ids.map((i) => byId.get(i)!).filter((i) => p.browse(i.project));
      if (o.strict && visible.length !== ids.length) return { kind: 'rejected', httpStatus: 400 };
      return { kind: 'ok', issues: visible.filter((i) => !m[2] || i.project === m[2]) };
    },
  };
  return {
    store, jira, now: () => NOW, calls, ...(o.clock ? { clock: o.clock } : {}),
    permissions: { canEditIssue: async () => p.canEdit, readablePages: async (ids) => { calls.readable.push(ids); return new Set(ids.filter(p.readable)); } },
  };
}

/** PAY-20: a-1 (page 101) was invalidated and superseded by a-2 (page 100). Call after seedWorld. */
export async function seedSupersession<S extends ContractStore>(store: S): Promise<S> {
  await pin(store, '10020', 'a-1', 'Old rule', '101');
  await pin(store, '10020', 'a-2', 'New rule', '100');
  await decide(store, '10020', 'a-1', 'invalidated', 'Rule replaced');
  const snap = (await store.get('10020'))!;
  const r = resolve(snap, { assumptionId: 'a-1', kind: 'superseded', supersededBy: 'a-2', reason: 'Replaced by a-2', actor: user, expectedRev: snap.contract.rev }, NOW);
  if (!r.ok) throw new Error(`seed resolve failed: ${r.error}`);
  await put(store, r.value);
  return store;
}
