// Home and Dashboard read model. The Jira search and permission ports are fakes that behave as documented; these tests prove
// how ContextLock handles their answers, not what Jira or Confluence do. Live checks are listed in the M12.2 report.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  buildJql, getDashboard, getHome, openCursor, parseFilters, sealCursor, DECISION_ISSUE_CAP, JQL_CHUNK, SCAN_CAP_ROWS, SEARCH_CALL_CAP, TIME_BUDGET_MS,
  type DashboardDeps, type DashboardView, type Filters, type HomeView, type IssueRow,
} from '../../src/contract/dashboard.ts';
import type { ContractStore } from '../../src/contract/store.ts';
import { buildWorld, seedWorld, depsFor, EDITOR, JIRA, OUTSIDER, PROFILES, READER, RESTRICTED_EDITOR, SECRETS, type FakeOptions, type Profile } from '../fixtures/dashboard-world.ts';
import { FakeKvs } from '../fixtures/fake-kvs.ts';
import { EntityContractStore } from '../../src/forge/store.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';

let store: MemoryContractStore;
before(async () => { store = await buildWorld(); });

const home = async (p: Profile, o: FakeOptions = {}, s: ContractStore = store) => {
  const r = await getHome(depsFor(s, p, o));
  assert.ok(r.ok, `home failed for ${p.name}: ${JSON.stringify(r)}`);
  return r as HomeView;
};
const keys = (rows: IssueRow[]) => rows.map((r) => r.key).sort();

describe('Home: four authorization profiles', () => {
  test('Editor sees every issue, with real counts', async () => {
    const h = await home(EDITOR);
    assert.equal(h.issues, 8);
    assert.deepEqual(h.counts, { 'needs-revalidation': 1, 'source-deleted': 0, unverifiable: 1, invalidated: 3, current: 2, resolved: 1 });
    assert.equal(h.monitored, 7);
    assert.equal(h.complete, true);
    assert.deepEqual(h.incomplete, []);
    assert.equal(h.attentionTotal, 5);
  });

  test('Reader: no hidden issue, restricted source is Unverifiable, and nothing secret appears anywhere', async () => {
    const h = await home(READER);
    assert.equal(h.issues, 7);
    assert.deepEqual(h.counts, { 'needs-revalidation': 1, 'source-deleted': 0, unverifiable: 2, invalidated: 2, current: 1, resolved: 1 });
    assert.ok(!h.attention.some((r) => r.key === 'HID-1'));
    assert.doesNotMatch(JSON.stringify(h), SECRETS);
  });

  test('Restricted Editor: browses everything, but a source it cannot read is Unverifiable and its reasons stay hidden', async () => {
    const h = await home(RESTRICTED_EDITOR);
    assert.equal(h.issues, 8);
    assert.deepEqual(h.counts, { 'needs-revalidation': 1, 'source-deleted': 0, unverifiable: 2, invalidated: 3, current: 1, resolved: 1 });
    // HID-1 is browsable, so its summary is legitimately visible; the restricted page's reasons are not.
    assert.doesNotMatch(JSON.stringify(h.decisions), /SECRET-REASON-(confirmed|invalid)-103/);
    assert.ok(!JSON.stringify(h).includes('SECRET-BODY'));
  });

  test('Outsider: nothing, not even a count', async () => {
    const h = await home(OUTSIDER);
    assert.equal(h.issues, 0);
    assert.equal(h.monitored, 0);
    assert.deepEqual(Object.values(h.counts), [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(h.attention, []);
    assert.deepEqual(h.decisions, []);
    assert.equal(h.attentionTotal, 0);
    assert.doesNotMatch(JSON.stringify(h), /SECRET|PAY-|HID-/);
  });

  test('the response has a fixed shape: no field can carry a hidden or dropped count', async () => {
    for (const p of PROFILES) {
      const h = await home(p);
      assert.deepEqual(Object.keys(h).sort(), ['attention', 'attentionTotal', 'complete', 'counts', 'decisions', 'facets', 'generatedAt', 'incomplete', 'issues', 'monitored', 'ok']);
      assert.ok(!JSON.stringify(h).includes('99999'), 'the orphan id never appears');
    }
  });

  test('an invalidated assumption on an unreadable source stays Invalidated and exposes nothing about the page', async () => {
    const h = await home(READER);
    const row = h.attention.find((r) => r.key === 'PAY-4');
    assert.equal(row?.contract, 'invalidated');
    assert.deepEqual(Object.keys(row!).sort(), ['active', 'attention', 'contract', 'freshness', 'issueId', 'jiraStatus', 'key', 'needsReview', 'project', 'summary']);
    assert.equal(row?.freshness, 'unknown', 'a source the viewer cannot read has no visible freshness');
  });

  test('an overdue check is Unverifiable for everyone, including an Editor', async () => {
    assert.equal((await home(EDITOR)).attention.find((r) => r.key === 'PAY-7')?.contract, 'unverifiable');
  });

  test('Jira answering 400 for unbrowsable ids (instead of dropping them) gives the same result', async () => {
    for (const p of [EDITOR, READER, RESTRICTED_EDITOR, OUTSIDER]) {
      const loose = await home(p);
      const strict = await home(p, { strict: true });
      assert.deepEqual(strict.counts, loose.counts, p.name);
      assert.deepEqual(keys(strict.attention), keys(loose.attention), p.name);
    }
  });

  test('attention list is ordered by urgency and capped', async () => {
    const h = await home(EDITOR);
    assert.deepEqual(h.attention.map((r) => r.key), ['PAY-1', 'PAY-7', 'HID-1', 'PAY-4', 'PAY-10']);
  });
});

describe('Home: recent human decisions', () => {
  test('Editor sees decisions with reasons, newest first, only human ones', async () => {
    const d = (await home(EDITOR)).decisions;
    assert.ok(d.length >= 4);
    assert.ok(d.every((x) => ['revalidated', 'invalidated', 'superseded', 'retired'].includes(x.action)));
    assert.ok(d.some((x) => x.reason === 'SECRET-REASON-confirmed-103'));
    assert.deepEqual(d.map((x) => x.at), [...d.map((x) => x.at)].sort().reverse());
  });

  test('Reader: a confirmation on an unreadable source is dropped, other reasons on it are removed, the hidden issue never appears', async () => {
    const d = (await home(READER)).decisions;
    assert.ok(!d.some((x) => x.issueKey === 'HID-1'));
    assert.ok(!d.some((x) => x.issueKey === 'PAY-3'), 'a confirmation would reveal that the restricted page changed');
    const tax = d.find((x) => x.issueKey === 'PAY-4');
    assert.ok(tax, 'the invalidation itself is visible, as in the issue panel');
    assert.equal(tax.reason, undefined);
    assert.equal(d.find((x) => x.issueKey === 'PAY-10')?.reason, 'Visible reason');
    assert.doesNotMatch(JSON.stringify(d), SECRETS);
  });

  test('Outsider gets no decisions', async () => {
    assert.deepEqual((await home(OUTSIDER)).decisions, []);
  });
});

describe('Home: incomplete scans are reported, never hidden', () => {
  test('a search batch that fails while another succeeds is reported as incomplete', async () => {
    const ids = ['10001', '10002', ...Array.from({ length: 150 }, (_, i) => String(40000 + i))];
    const two: ContractStore = Object.create(store, { scanIssues: { value: async () => ({ issueIds: ids, rows: ids.length }) } });
    const h = await home(EDITOR, { override: (_j, n) => (n === 1 ? { kind: 'transient', httpStatus: 503 } : { kind: 'ok', issues: [] }) }, two);
    assert.ok(h.incomplete.includes('search-incomplete'));
    assert.equal(h.complete, false);
    assert.equal(h.issues, 0);
  });

  test('every search failing is an error, not an empty Home', async () => {
    const r = await getHome(depsFor(store, EDITOR, { override: () => ({ kind: 'transient', httpStatus: 503 }) }));
    assert.deepEqual(r, { ok: false, error: 'transient' });
  });

  test('a search the user may not run is forbidden', async () => {
    const r = await getHome(depsFor(store, EDITOR, { override: () => ({ kind: 'unavailable', httpStatus: 403 }) }));
    assert.deepEqual(r, { ok: false, error: 'forbidden' });
  });

  test('a non-numeric issue id in the scan never reaches Jira: Home and Dashboard still answer and say a record was skipped', async () => {
    const scanned = Object.create(store, { scanIssues: { value: async () => ({ issueIds: ['10001', 'not-a-number', '1) OR (project = X', ''], rows: 4 }) } }) as ContractStore;
    const deps = depsFor(scanned, EDITOR);
    const h = await getHome(deps);
    assert.ok(h.ok, JSON.stringify(h));
    assert.ok((h as HomeView).incomplete.includes('record-error'));
    const d = await getDashboard(deps, { accountId: 'acc-1', filters: {} });
    assert.ok(d.ok, JSON.stringify(d));
    assert.ok((d as DashboardView).incomplete.includes('record-error'));
    assert.ok(deps.calls.search.every((q) => /^id in \(\d+(,\d+)*\)/.test(q)), 'only digit ids may reach a JQL query');
  });

  test('a corrupt stored record skips that issue and says so', async () => {
    const bad = await buildWorld();
    bad.writeRaw('assumption', '10002:zz', JSON.stringify({ issueId: '10002', source: { pageId: '100' } }));
    const h = await home(EDITOR, {}, bad);
    assert.ok(h.incomplete.includes('record-error'));
    assert.ok(!h.attention.some((r) => r.key === 'PAY-2'));
    assert.equal(h.issues, 7);
  });

  test('a scan longer than the cap stops and says so', async () => {
    let pages = 0;
    const endless: ContractStore = { ...store, scanIssues: async () => { pages++; return { issueIds: ['10001'], rows: 100, nextCursor: String(pages) }; } } as ContractStore;
    Object.setPrototypeOf(endless, store);
    const h = await getHome(depsFor(endless, EDITOR));
    assert.ok(h.ok);
    assert.ok(h.incomplete.includes('scan-cap'));
    assert.equal(pages, SCAN_CAP_ROWS / 100);
  });

  test('the time budget stops new reads and reports it', async () => {
    let t = 0;
    const h = await home(EDITOR, { clock: () => (t += TIME_BUDGET_MS / 3) });
    assert.ok(h.incomplete.includes('time-budget'));
    assert.equal(h.complete, false);
  });

  test('more issues than the decision sample marks decisions as sampled', async () => {
    const big = await buildWorld();
    const ids = Array.from({ length: DECISION_ISSUE_CAP + 5 }, (_, i) => String(20000 + i));
    const many: ContractStore = Object.create(big, { scanIssues: { value: async () => ({ issueIds: ids, rows: ids.length }) },
      assumptionsOf: { value: async (id: string) => big.assumptionsOf(id === '20000' ? '10002' : '10002') } });
    const deps = depsFor(many, EDITOR);
    const search = deps.jira.searchIssues.bind(deps.jira);
    deps.jira.searchIssues = async (jql, as) => { void search; const m = /\(([\d,]+)\)/.exec(jql)![1]!.split(','); return { kind: 'ok', issues: m.map((id) => ({ id, key: `PAY-${id}`, summary: 's', project: 'PAY', jiraStatus: 'To Do' })) }; };
    const h = await getHome(deps);
    assert.ok(h.ok);
    assert.ok(h.incomplete.includes('decisions-sampled'));
  });
});

describe('authorization gate', () => {
  test('only digit ids reach Jira, and every query matches the one allowed shape', async () => {
    const deps = depsFor(store, EDITOR);
    await getHome(deps);
    assert.ok(deps.calls.search.length > 0);
    for (const q of deps.calls.search) assert.match(q, /^id in \(\d+(,\d+)*\)$/);
  });

  test('an issue Jira returns that was not asked about is ignored, even though its data exists', async () => {
    const one: ContractStore = Object.create(store, { scanIssues: { value: async () => ({ issueIds: ['10001'], rows: 1 }) } });
    const h = await home(READER, { override: () => ({ kind: 'ok', issues: [JIRA[0]!, JIRA[5]!] }) }, one);
    assert.deepEqual(h.attention.map((r) => r.key), ['PAY-1']);
    assert.doesNotMatch(JSON.stringify(h), SECRETS);
  });

  test('the orphan assumption of a deleted issue is dropped without an error', async () => {
    const h = await home(EDITOR);
    assert.equal(h.issues, 8);
    assert.equal(h.complete, true);
  });

  test('a batch Jira rejects is split, with a bounded number of calls', async () => {
    const deps = depsFor(store, EDITOR, { strict: true });
    await getHome(deps);
    assert.ok(deps.calls.search.length <= SEARCH_CALL_CAP);
  });

  test('past the call cap the rest is reported as incomplete', async () => {
    const calls: string[] = [];
    const s: ContractStore = Object.create(store, { scanIssues: { value: async () => ({ issueIds: Array.from({ length: 3000 }, (_, i) => String(30000 + i)), rows: 3000 }) } });
    const deps = depsFor(s, EDITOR, { override: (j) => { calls.push(j); return { kind: 'rejected', httpStatus: 400 }; } });
    const h = await getHome(deps);
    assert.ok(h.ok);
    assert.ok(h.incomplete.includes('search-incomplete'));
    assert.equal(calls.length, SEARCH_CALL_CAP);
  });

  test('reads run with bounded concurrency', async () => {
    let inflight = 0; let peak = 0;
    const slow: ContractStore = Object.create(store, { assumptionsOf: { value: async (id: string) => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 2)); inflight--; return store.assumptionsOf(id); } } });
    await home(EDITOR, {}, slow);
    assert.ok(peak > 1 && peak <= 10, `peak ${peak}`);
  });
});

describe('JQL construction and filters', () => {
  test('hostile ids and project keys are rejected before any request', () => {
    for (const bad of [[''], ['1) OR project = HID'], ['1,2'], ['-1'], ['1 OR 1=1'], ['١٢٣'], ['9'.repeat(21)]]) assert.throws(() => buildJql(bad), /invalid/);
    assert.throws(() => buildJql([]), /invalid/);
    assert.throws(() => buildJql(Array.from({ length: JQL_CHUNK + 1 }, (_, i) => String(i + 1))), /invalid/);
    for (const bad of ['pay', 'PAY" OR 1=1 --', 'PAY OR project = HID', 'P', 'A'.repeat(11), '']) assert.throws(() => buildJql(['1'], bad), /invalid project/);
    assert.equal(buildJql(['1', '2'], 'PAY'), 'id in (1,2) AND project = "PAY"');
  });

  test('parseFilters accepts only allow-listed values', () => {
    assert.deepEqual(parseFilters({ project: 'PAY', contract: ['current', 'current'] }), { project: 'PAY', contract: ['current'] });
    for (const bad of [{ project: 5 }, { project: 'pay' }, { project: "PAY' OR" }, { contract: 'current' }, { contract: ['nope'] }, { contract: [{}] }, { contract: ['empty'] }, { contract: Array(9).fill('current') }]) {
      assert.equal(parseFilters(bad as never), null, JSON.stringify(bad));
    }
  });

  test('a project filter narrows the JQL and the result', async () => {
    const deps = depsFor(store, EDITOR);
    const r = await getDashboard(deps, { accountId: EDITOR.accountId, filters: { project: 'HID' } });
    assert.ok(r.ok);
    assert.deepEqual(r.rows.map((x) => x.key), ['HID-1']);
    assert.ok(deps.calls.search.every((q) => q.endsWith('AND project = "HID"')));
  });
});

describe('Dashboard paging and cursors', () => {
  let small: MemoryContractStore;
  before(async () => { small = await buildWorld(3); });

  async function walk(p: Profile, filters: Filters = {}): Promise<{ rows: IssueRow[]; pages: number; incomplete: boolean }> {
    const seen = new Map<string, IssueRow>();
    let cursor: string | undefined; let pages = 0; let incomplete = false;
    do {
      const r = await getDashboard(depsFor(small, p), { accountId: p.accountId, filters, ...(cursor ? { cursor } : {}) });
      assert.ok(r.ok, JSON.stringify(r));
      for (const row of (r as DashboardView).rows) if (!seen.has(row.issueId)) seen.set(row.issueId, row);
      incomplete ||= (r as DashboardView).incomplete.length > 0;
      cursor = (r as DashboardView).nextCursor; pages++;
    } while (cursor !== undefined && pages < 20);
    return { rows: [...seen.values()], pages, incomplete };
  }

  test('walking every cursor covers exactly the issues one big window returns, for every profile', async () => {
    for (const p of PROFILES) {
      const w = await walk(p);
      const ref = (await getDashboard(depsFor(store, p), { accountId: p.accountId, filters: {} })) as DashboardView;
      assert.equal(ref.nextCursor, undefined);
      assert.ok(w.pages > 1 || p === OUTSIDER, `${p.name} should need several windows`);
      assert.deepEqual(keys(w.rows), keys(ref.rows), p.name);
      assert.equal(w.rows.length, (await home(p, {}, small)).issues, p.name);
      assert.doesNotMatch(JSON.stringify(w.rows), p === READER || p === OUTSIDER ? /SECRET-|HID-/ : /SECRET-BODY|SECRET-REASON/);
    }
  });

  test('a contract filter returns only matching rows', async () => {
    const w = await walk(EDITOR, { contract: ['invalidated'] });
    assert.deepEqual(keys(w.rows), ['HID-1', 'PAY-10', 'PAY-4']);
  });

  test('every cursor failure is bad-request, whatever the shape', async () => {
    const good = (await getDashboard(depsFor(small, EDITOR), { accountId: EDITOR.accountId, filters: {} })) as DashboardView;
    assert.ok(good.nextCursor);
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const forged = [
      '', 'not-base64!!', 'AAAA', enc(null), enc([]), enc({}), enc({ v: 2, a: EDITOR.accountId, f: 'x', k: '3' }), enc({ v: 1, a: 'someone-else', f: 'x', k: '3' }),
      enc({ v: 1, a: EDITOR.accountId, f: 'x', k: '3' }), 'x'.repeat(4001), enc({ v: 1, a: EDITOR.accountId, k: 3 }),
      sealCursor(EDITOR.accountId, {}, 'bad cursor with spaces'), sealCursor(EDITOR.accountId, {}, '\u0000\u0001'), sealCursor(EDITOR.accountId, {}, ''),
    ];
    for (const cursor of forged) {
      assert.deepEqual(await getDashboard(depsFor(small, EDITOR), { accountId: EDITOR.accountId, filters: {}, cursor }), { ok: false, error: 'bad-request' }, cursor.slice(0, 30));
    }
  });

  test('a cursor cannot be replayed by another account or under other filters', async () => {
    const mine = ((await getDashboard(depsFor(small, EDITOR), { accountId: EDITOR.accountId, filters: {} })) as DashboardView).nextCursor!;
    assert.deepEqual(await getDashboard(depsFor(small, READER), { accountId: READER.accountId, filters: {}, cursor: mine }), { ok: false, error: 'bad-request' });
    assert.deepEqual(await getDashboard(depsFor(small, EDITOR), { accountId: EDITOR.accountId, filters: { project: 'PAY' }, cursor: mine }), { ok: false, error: 'bad-request' });
    assert.ok((await getDashboard(depsFor(small, EDITOR), { accountId: EDITOR.accountId, filters: {}, cursor: mine })).ok);
  });

  test('a cursor that passes the seal but names a position the store refuses is bad-request and leaks nothing', async () => {
    const refusing: ContractStore = Object.create(small, { scanIssues: { value: async (c?: string) => { if (c !== undefined) throw new Error('invalid cursor'); return small.scanIssues(); } } });
    const r = await getDashboard(depsFor(refusing, EDITOR), { accountId: EDITOR.accountId, filters: {}, cursor: sealCursor(EDITOR.accountId, {}, 'zz') });
    assert.deepEqual(r, { ok: false, error: 'bad-request' });
  });

  test('a forged cursor under another profile cannot widen what that profile sees', async () => {
    // The seal is bound to the account, so the best an attacker can do is replay their own cursor: they still get only what Jira allows them.
    const own = sealCursor(READER.accountId, {}, '2');
    const r = await getDashboard(depsFor(small, READER), { accountId: READER.accountId, filters: {}, cursor: own });
    assert.ok(r.ok);
    assert.doesNotMatch(JSON.stringify(r), /SECRET-|HID-/);
  });

  test('openCursor round-trips and rejects a changed filter', () => {
    const c = sealCursor('acc', { project: 'PAY' }, '7');
    assert.equal(openCursor('acc', { project: 'PAY' }, c), '7');
    assert.equal(openCursor('acc', { project: 'WEB' }, c), null);
    assert.equal(openCursor('other', { project: 'PAY' }, c), null);
  });
});

describe('the Custom Entity Store adapter gives the same answers as the in-memory store', () => {
  test('Home for every profile matches, and a forged kvs cursor is refused', async () => {
    const entity = await seedWorld(new EntityContractStore(new FakeKvs(), { pageSize: 3 }));
    for (const p of PROFILES) {
      const a = await getHome(depsFor(entity, p));
      const b = await getHome(depsFor(store, p));
      assert.ok(a.ok && b.ok);
      assert.deepEqual({ ...a, generatedAt: '' }, { ...b, generatedAt: '' }, p.name);
    }
    const r = await getDashboard(depsFor(entity, EDITOR), { accountId: EDITOR.accountId, filters: {}, cursor: sealCursor(EDITOR.accountId, {}, 'not-a-number') });
    assert.deepEqual(r, { ok: false, error: 'bad-request' });
  });
});
