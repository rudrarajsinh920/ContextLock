// Confluence, Jira and permission adapters against fakes of the @forge/api surface they use.
// Mocked: they check the mapping and the conservative failure handling, not live Atlassian APIs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { forgePorts, type ForgeApi } from '../../src/forge/products.ts';

// route`` returns an object; its private value_ holds the escaped path.
const pathOf = (p: unknown) => (p as { value_?: string }).value_ ?? String(p);
const page = { id: '123', status: 'current', title: 'Refund policy', version: { number: 4 }, body: { storage: { value: '<h1>A</h1>' } } };

type Res = { status: number; json(): Promise<unknown> };
function fakeApi(over: { confluence?: () => Promise<Res>; jira?: () => Promise<Res>; canEdit?: () => Promise<unknown>; canRead?: (id: string) => Promise<unknown> } = {}) {
  const calls: string[] = [];
  const respond = (status: number, json: unknown): Res => ({ status, json: async () => json });
  const requester = (as: string) => ({
    requestConfluence: async (path: unknown) => { calls.push(`${as} confluence ${pathOf(path)}`); return over.confluence ? over.confluence() : respond(200, page); },
    requestJira: async (path: unknown, init?: { method?: string; body?: string }) => { calls.push(`${as} jira ${pathOf(path)}${init?.method ? ` ${init.method} ${init.body}` : ''}`); return over.jira ? over.jira() : respond(200, { id: '10001', key: 'PAY-1' }); },
  });
  const api: ForgeApi = {
    asApp: () => requester('app'),
    asUser: () => requester('user'),
    authorize: () => ({
      onJiraIssue: () => ({ canEdit: over.canEdit ?? (async () => true) }),
      onConfluenceContent: (id: string) => ({ canRead: () => (over.canRead ? over.canRead(id) : Promise.resolve(true)) }),
    }),
  };
  return { api, calls };
}

describe('Confluence port', () => {
  test('fetches the v2 page with the storage body, as the requested principal', async () => {
    const { api, calls } = fakeApi();
    const r = await forgePorts(api).confluence.getPage('123', 'user');
    assert.deepEqual(r, { kind: 'page', pageId: '123', version: 4, status: 'current', title: 'Refund policy', body: '<h1>A</h1>' });
    assert.match(calls[0]!, /^user confluence \/wiki\/api\/v2\/pages\/123\?body-format=storage$/);
  });

  test('a network failure or an unreadable body is transient, never an answer', async () => {
    const thrown = fakeApi({ confluence: async () => { throw new Error('socket hang up'); } });
    assert.equal((await forgePorts(thrown.api).confluence.getPage('123', 'app')).kind, 'transient');
    const badJson = fakeApi({ confluence: async () => ({ status: 200, json: async () => { throw new SyntaxError('x'); } }) });
    assert.equal((await forgePorts(badJson.api).confluence.getPage('123', 'app')).kind, 'transient');
  });

  test('404 is unavailable', async () => {
    const { api } = fakeApi({ confluence: async () => ({ status: 404, json: async () => ({}) }) });
    assert.equal((await forgePorts(api).confluence.getPage('123', 'app')).kind, 'unavailable');
  });

  test('an invalid page id never reaches the network', async () => {
    const { api, calls } = fakeApi();
    await assert.rejects(forgePorts(api).confluence.getPage('../1', 'app'));
    assert.equal(calls.length, 0);
  });
});

describe('Confluence page titles', () => {
  test('reads titles as the user, never as the app, in one bulk call', async () => {
    const { api, calls } = fakeApi({ confluence: async () => ({ status: 200, json: async () => ({ results: [{ id: '123', title: 'Refund policy' }] }) }) });
    const titles = await forgePorts(api).confluence.getPageTitles(['123', '123'], 'user');
    assert.deepEqual([...titles], [['123', 'Refund policy']]);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!, /^user confluence \/wiki\/api\/v2\/pages\?id=123&limit=250$/);
  });

  test('a network failure or an invalid id gives no titles and sends nothing bad', async () => {
    const thrown = fakeApi({ confluence: async () => { throw new Error('socket hang up'); } });
    assert.equal((await forgePorts(thrown.api).confluence.getPageTitles(['123'], 'user')).size, 0);
    const bad = fakeApi();
    assert.equal((await forgePorts(bad.api).confluence.getPageTitles(['../1'], 'user')).size, 0);
    assert.equal(bad.calls.length, 0);
    assert.equal((await forgePorts(bad.api).confluence.getPageTitles([], 'user')).size, 0);
    assert.equal(bad.calls.length, 0);
  });
});

describe('Jira port', () => {
  test('gets the issue as the user', async () => {
    const { api, calls } = fakeApi();
    assert.deepEqual(await forgePorts(api).jira.getIssue('PAY-1', 'user'), { kind: 'issue', id: '10001', key: 'PAY-1' });
    assert.match(calls[0]!, /^user jira \/rest\/api\/3\/issue\/PAY-1\?fields=summary$/);
  });

  test('a network failure is transient', async () => {
    const { api } = fakeApi({ jira: async () => { throw new Error('timeout'); } });
    assert.equal((await forgePorts(api).jira.getIssue('PAY-1', 'user')).kind, 'transient');
  });
});

describe('Permission port', () => {
  test('only an explicit true grants a permission', async () => {
    assert.equal(await forgePorts(fakeApi().api).permissions.canEditIssue('10001'), true);
    for (const answer of [false, {}, 'true', undefined]) {
      assert.equal(await forgePorts(fakeApi({ canEdit: async () => answer }).api).permissions.canEditIssue('10001'), false, String(answer));
    }
  });

  test('a failed permission check denies', async () => {
    const { api } = fakeApi({ canEdit: async () => { throw new Error('boom'); }, canRead: async () => { throw new Error('boom'); } });
    assert.equal(await forgePorts(api).permissions.canEditIssue('10001'), false);
    assert.deepEqual([...await forgePorts(api).permissions.readablePages(['123'])], []);
  });

  test('readablePages returns only the pages the user can read', async () => {
    const { api } = fakeApi({ canRead: async (id) => id === '123' });
    assert.deepEqual([...await forgePorts(api).permissions.readablePages(['123', '456', '123'])], ['123']);
  });
});

describe('Jira search and bounded permission checks', () => {
  test('searches as the user with POST and a body, never as the app', async () => {
    const { api, calls } = fakeApi({ jira: async () => ({ status: 200, json: async () => ({ issues: [{ id: '10001', key: 'PAY-1', fields: { summary: 's', project: { key: 'PAY' }, status: { name: 'To Do' } } }], isLast: true }) }) });
    const r = await forgePorts(api).jira.searchIssues('id in (10001)', 'user');
    assert.equal(r.kind, 'ok');
    assert.equal(calls.length, 1);
    assert.match(calls[0]!, /^user jira \/rest\/api\/3\/search\/jql POST \{"jql":"id in \(10001\)","fields":\["summary","project","status"\],"maxResults":100\}$/);
  });

  test('a network failure is transient', async () => {
    const { api } = fakeApi({ jira: async () => { throw new Error('socket hang up'); } });
    assert.equal((await forgePorts(api).jira.searchIssues('id in (1)', 'user')).kind, 'transient');
  });

  test('readablePages checks every page but never more than ten at once, and denies on a throw', async () => {
    let inflight = 0; let peak = 0;
    const { api } = fakeApi({ canRead: async (id) => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 1)); inflight--; if (id === '7') throw new Error('x'); return id !== '8'; } });
    const ids = Array.from({ length: 40 }, (_, i) => String(i));
    const ok = await forgePorts(api).permissions.readablePages(ids);
    assert.ok(peak > 1 && peak <= 10, `peak ${peak}`);
    assert.ok(ok.has('0') && !ok.has('7') && !ok.has('8') && ok.size === 38);
  });
});
