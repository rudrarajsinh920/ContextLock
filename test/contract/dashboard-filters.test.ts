// M12.3: Dashboard filters, source freshness and re-authorization on every page. The fake Jira and Confluence behave as
// documented; live behaviour is listed in the M12.3 report.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  buildKeyJql, getDashboard, getHome, parseFilters, sealCursor, type DashboardView, type Filters, type HomeView,
} from '../../src/contract/dashboard.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { buildWorld, depsFor, EDITOR, OUTSIDER, READER, SECRETS, type Profile } from '../fixtures/dashboard-world.ts';

let store: MemoryContractStore;
before(async () => { store = await buildWorld(); });

const dash = async (p: Profile, filters: Filters, cursor?: string, s = store) => {
  const r = await getDashboard(depsFor(s, p), { accountId: p.accountId, filters, ...(cursor ? { cursor } : {}) });
  assert.ok(r.ok, JSON.stringify(r));
  return r as DashboardView;
};
const keys = (v: DashboardView) => v.rows.map((r) => r.key).sort();

describe('issue-key search', () => {
  test('finds one authorized issue directly, without scanning', async () => {
    const deps = depsFor(store, EDITOR);
    const r = (await getDashboard(deps, { accountId: EDITOR.accountId, filters: { key: 'PAY-2' } })) as DashboardView;
    assert.deepEqual(r.rows.map((x) => x.key), ['PAY-2']);
    assert.deepEqual(deps.calls.search, ['key = "PAY-2"']);
    assert.equal(r.nextCursor, undefined);
  });

  test('an issue the user cannot browse looks the same as one that does not exist', async () => {
    const hidden = await dash(READER, { key: 'HID-1' });
    const missing = await dash(READER, { key: 'PAY-999' });
    assert.deepEqual(hidden, missing);
    assert.deepEqual(hidden.rows, []);
    assert.ok(!SECRETS.test(JSON.stringify(hidden)));
    assert.deepEqual((await dash(OUTSIDER, { key: 'PAY-1' })).rows, []);
  });

  test('other filters still apply to the found issue', async () => {
    assert.deepEqual((await dash(EDITOR, { key: 'PAY-2', contract: ['invalidated'] })).rows, []);
    assert.deepEqual((await dash(EDITOR, { key: 'PAY-2', project: 'HID' })).rows, []);
    assert.deepEqual(keys(await dash(EDITOR, { key: 'PAY-2', contract: ['current'] })), ['PAY-2']);
  });

  test('a key lookup never pages: a cursor with it is refused', async () => {
    const r = await getDashboard(depsFor(store, EDITOR), { accountId: EDITOR.accountId, filters: { key: 'PAY-2' }, cursor: sealCursor(EDITOR.accountId, { key: 'PAY-2' }, '3') });
    assert.deepEqual(r, { ok: false, error: 'bad-request' });
  });

  test('hostile keys never reach Jira', () => {
    for (const bad of ['PAY', 'PAY-1" OR project = HID', 'PAY-1 ORDER BY x', '', 'pay-', 'PAY-1\n', 'A-1']) {
      assert.throws(() => buildKeyJql(bad), /invalid issue key/, JSON.stringify(bad));
    }
    assert.equal(parseFilters({ key: 'PAY-1" OR 1=1' }), null);
    assert.equal(parseFilters({ key: ' pay-12 ' })?.key, 'PAY-12');
  });
});

describe('Jira status, stale and project filters', () => {
  test('Jira status is matched exactly, after authorization', async () => {
    assert.deepEqual(keys(await dash(EDITOR, { jiraStatus: 'Done' })), ['PAY-5']);
    assert.deepEqual(keys(await dash(READER, { jiraStatus: 'To Do' })), ['PAY-10', 'PAY-2', 'PAY-4', 'PAY-7']);
    assert.deepEqual((await dash(READER, { jiraStatus: 'to do' })).rows, []);
  });

  test('stale sources: only an overdue check, for every profile that can browse it', async () => {
    assert.deepEqual(keys(await dash(EDITOR, { stale: true })), ['PAY-7']);
    assert.deepEqual(keys(await dash(READER, { stale: true })), ['PAY-7']);
    assert.deepEqual((await dash(OUTSIDER, { stale: true })).rows, []);
  });

  test('filters combine', async () => {
    assert.deepEqual(keys(await dash(EDITOR, { project: 'PAY', contract: ['invalidated'], jiraStatus: 'To Do' })), ['PAY-10', 'PAY-4']);
  });

  test('parseFilters accepts only allowed values', () => {
    for (const bad of [{ stale: false }, { stale: 1 }, { jiraStatus: '' }, { jiraStatus: 'a\u0000b' }, { jiraStatus: 'x'.repeat(81) }, { jiraStatus: ['a'] }]) {
      assert.equal(parseFilters(bad as never), null, JSON.stringify(bad));
    }
    assert.deepEqual(parseFilters({ jiraStatus: 'In Progress', stale: true }), { jiraStatus: 'In Progress', stale: true });
  });
});

describe('row detail: attention and source freshness', () => {
  test('counts and freshness come from the authorized views', async () => {
    const rows = new Map((await dash(EDITOR, {})).rows.map((r) => [r.key, r]));
    assert.equal(rows.get('PAY-1')?.attention, 1);
    assert.equal(rows.get('PAY-2')?.attention, 0);
    assert.equal(rows.get('PAY-2')?.freshness, 'fresh');
    assert.equal(rows.get('PAY-2')?.oldestCheck, '2026-12-13T10:00:00.000Z');
    assert.equal(rows.get('PAY-7')?.freshness, 'stale');
    assert.equal(rows.get('PAY-7')?.attention, 1);
  });

  test('a source the viewer cannot read has no visible check time', async () => {
    const r = new Map((await dash(READER, {})).rows.map((x) => [x.key, x]));
    assert.equal(r.get('PAY-3')?.freshness, 'unknown');
    assert.equal(r.get('PAY-3')?.oldestCheck, undefined);
    assert.equal(r.get('PAY-4')?.oldestCheck, undefined);
    assert.equal(r.get('PAY-1')?.freshness, 'fresh');
  });
});

describe('facets', () => {
  test('are drawn from authorized issues only', async () => {
    const e = (await getHome(depsFor(store, EDITOR))) as HomeView;
    assert.deepEqual(e.facets.projects, ['HID', 'PAY']);
    const r = (await getHome(depsFor(store, READER))) as HomeView;
    assert.deepEqual(r.facets.projects, ['PAY']);
    assert.ok(!SECRETS.test(JSON.stringify(r.facets)));
    const o = (await getHome(depsFor(store, OUTSIDER))) as HomeView;
    assert.deepEqual(o.facets, { projects: [], statuses: [] });
  });
});

describe('every page is authorized again', () => {
  test('a cursor from an Editor session returns nothing once the same account loses access', async () => {
    const small = await buildWorld(3);
    const first = await dash(EDITOR, {}, undefined, small);
    assert.ok(first.nextCursor);
    const revoked: Profile = { ...OUTSIDER, accountId: EDITOR.accountId };
    const second = await dash(revoked, {}, first.nextCursor, small);
    assert.deepEqual(second.rows, []);
  });

  test('a cursor does not survive a change of any filter', async () => {
    const small = await buildWorld(3);
    const first = await dash(EDITOR, {}, undefined, small);
    for (const other of [{ stale: true as const }, { jiraStatus: 'To Do' }, { project: 'PAY' }, { contract: ['current' as const] }]) {
      const r = await getDashboard(depsFor(small, EDITOR), { accountId: EDITOR.accountId, filters: other, cursor: first.nextCursor! });
      assert.deepEqual(r, { ok: false, error: 'bad-request' }, JSON.stringify(other));
    }
  });
});
