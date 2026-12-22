// Home and Dashboard resolvers: the caller is the Forge context account, never the payload; every payload field is validated.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { Deps } from '../../src/contract/service.ts';
import { resolverHandlers } from '../../src/forge/resolvers.ts';
import { sealCursor } from '../../src/contract/dashboard.ts';
import { buildWorld, depsFor, EDITOR, READER, SECRETS } from '../fixtures/dashboard-world.ts';
import type { MemoryContractStore } from '../../src/contract/store.ts';

let store: MemoryContractStore;
before(async () => { store = await buildWorld(3); });

const make = (p = EDITOR) => resolverHandlers(() => depsFor(store, p) as unknown as Deps, () => depsFor(store, p));
const ctx = (accountId: unknown = EDITOR.accountId) => ({ accountId });
type Any = Record<string, any>;

describe('Home resolvers', () => {
  test('exist only when dashboard deps are supplied, so the issue panel wiring is unchanged', () => {
    const h = resolverHandlers(() => depsFor(store, EDITOR) as unknown as Deps) as Any;
    assert.equal(h['getHome'], undefined);
    assert.equal(h['getDashboard'], undefined);
    assert.equal(typeof h['getPanel'], 'function');
  });

  test('getHome needs only an account: no issue in the context', async () => {
    const r = (await (make() as Any)['getHome']({ payload: undefined, context: ctx() })) as Any;
    assert.equal(r.ok, true);
    assert.equal(r.value.issues, 8);
    assert.equal(r.value.ok, undefined, 'the reply shape is { ok, value } like every other resolver');
  });

  test('a bad or missing account is bad-request', async () => {
    for (const context of [undefined, null, {}, { accountId: 5 }, { accountId: '' }, { accountId: 'a b' }, { accountId: 'x'.repeat(129) }]) {
      assert.deepEqual(await (make() as Any)['getHome']({ payload: {}, context }), { ok: false, error: 'bad-request' }, JSON.stringify(context));
    }
  });

  test('the payload cannot name another account or another set of issues', async () => {
    const r = (await (make(READER) as Any)['getHome']({ payload: { accountId: EDITOR.accountId, issueId: '10006', project: 'HID' }, context: ctx(READER.accountId) })) as Any;
    assert.equal(r.ok, true);
    assert.doesNotMatch(JSON.stringify(r), SECRETS);
  });

  test('getDashboard validates every field', async () => {
    const h = make() as Any;
    const bad: unknown[] = [
      { project: 'pay' }, { project: 5 }, { key: 'PAY' }, { key: 'PAY-1" OR 1=1' }, { key: 5 }, { stale: false }, { stale: 'yes' }, { jiraStatus: '' }, { jiraStatus: 'a\nb' }, { jiraStatus: 'x'.repeat(81) }, { jiraStatus: 5 }, { project: 'PAY" OR 1=1' }, { contract: 'current' }, { contract: ['nope'] }, { contract: [1] },
      { cursor: 5 }, { cursor: 'x'.repeat(4001) }, { cursor: 'garbage' }, [], 'str', 5,
    ];
    for (const payload of bad) assert.deepEqual(await h['getDashboard']({ payload, context: ctx() }), { ok: false, error: 'bad-request' }, JSON.stringify(payload));
  });

  test('getDashboard forwards the new filters', async () => {
    const h = make() as Any;
    const r = (await h['getDashboard']({ payload: { key: 'pay-7', jiraStatus: 'To Do', stale: true }, context: ctx() })) as Any;
    assert.equal(r.ok, true);
    assert.deepEqual(r.value.rows.map((x: { key: string }) => x.key), ['PAY-7']);
  });

  test('getDashboard pages with a cursor bound to the account in the Forge context', async () => {
    const h = make() as Any;
    const first = (await h['getDashboard']({ payload: {}, context: ctx() })) as Any;
    assert.equal(first.ok, true);
    assert.ok(first.value.nextCursor);
    const second = (await h['getDashboard']({ payload: { cursor: first.value.nextCursor }, context: ctx() })) as Any;
    assert.equal(second.ok, true);
    const stolen = await (make(READER) as Any)['getDashboard']({ payload: { cursor: first.value.nextCursor }, context: ctx(READER.accountId) });
    assert.deepEqual(stolen, { ok: false, error: 'bad-request' });
    assert.deepEqual(await h['getDashboard']({ payload: { cursor: sealCursor('someone-else', {}, '3') }, context: ctx() }), { ok: false, error: 'bad-request' });
  });

  test('an unexpected exception becomes internal-error with no detail', async () => {
    const boom = resolverHandlers(() => depsFor(store, EDITOR) as unknown as Deps, () => ({ ...depsFor(store, EDITOR), store: { ...store, scanIssues: async () => { throw new Error('SECRET-stack-detail'); } } as never })) as Any;
    const quiet = console.error; console.error = () => {};
    try {
      assert.deepEqual(await boom['getHome']({ payload: {}, context: ctx() }), { ok: false, error: 'internal-error' });
    } finally { console.error = quiet; }
  });
});

describe('getBlastRadius resolver', () => {
  const req = { pageId: '100', scope: 'section', sectionKey: 'rules', occurrence: 1 };

  test('takes the account from the context and replies { ok, value }', async () => {
    const r = (await (make(READER) as Any)['getBlastRadius']({ payload: req, context: ctx(READER.accountId) })) as Any;
    assert.equal(r.ok, true);
    assert.equal(r.value.ok, undefined);
    assert.ok(r.value.issues.length > 0);
    assert.doesNotMatch(JSON.stringify(r), SECRETS);
  });

  test('validates the payload and the account, and exists only with dashboard deps', async () => {
    const h = make() as Any;
    for (const payload of [undefined, {}, [], 'x', { ...req, pageId: 'abc' }, { ...req, occurrence: 0 }, { pageId: '100' }, { ...req, scope: undefined }]) {
      assert.deepEqual(await h['getBlastRadius']({ payload, context: ctx() }), { ok: false, error: 'bad-request' }, JSON.stringify(payload));
    }
    assert.deepEqual(await h['getBlastRadius']({ payload: req, context: undefined }), { ok: false, error: 'bad-request' });
    assert.equal((resolverHandlers(() => depsFor(store, EDITOR) as unknown as Deps) as Any)['getBlastRadius'], undefined);
  });

  test('a storage failure becomes internal-error with no detail', async () => {
    const boom = resolverHandlers(() => depsFor(store, EDITOR) as unknown as Deps, () => ({ ...depsFor(store, EDITOR), store: { assumptionsForPage: async () => { throw new Error('SECRET-stack-detail'); } } as never })) as Any;
    const quiet = console.error; console.error = () => {};
    try {
      assert.deepEqual(await boom['getBlastRadius']({ payload: req, context: ctx() }), { ok: false, error: 'internal-error' });
    } finally { console.error = quiet; }
  });
});

describe('getGraph resolver', () => {
  test('is read-only, takes the account from the Forge context and the focus from the payload', async () => {
    const r = (await (make() as Any)['getGraph']({ payload: { issueKey: 'pay-1' }, context: ctx() })) as Any;
    assert.equal(r.ok, true);
    assert.equal(r.value.ok, undefined, 'the reply shape is { ok, value }');
    assert.equal(r.value.focus.key, 'PAY-1');
    assert.ok(r.value.nodes.length > 3);
    const p = (await (make() as Any)['getGraph']({ payload: { pageId: '100' }, context: ctx() })) as Any;
    assert.equal(p.value.focus.pageId, '100');
  });

  test('validates the payload and the account', async () => {
    const h = make() as Any;
    for (const payload of [undefined, {}, [], 'x', { issueKey: 'PAY' }, { issueKey: 'PAY-1', pageId: '1' }, { pageId: 'abc' }, { issueKey: 'PAY-1" OR 1=1' }]) {
      assert.deepEqual(await h['getGraph']({ payload, context: ctx() }), { ok: false, error: 'bad-request' }, JSON.stringify(payload));
    }
    assert.deepEqual(await h['getGraph']({ payload: { issueKey: 'PAY-1' }, context: undefined }), { ok: false, error: 'bad-request' });
  });

  test('a Reader gets no secret and a hidden issue is not-found', async () => {
    const h = make(READER) as Any;
    const r = await h['getGraph']({ payload: { issueKey: 'PAY-3' }, context: ctx(READER.accountId) });
    assert.equal(r.ok, true);
    assert.ok(!SECRETS.test(JSON.stringify(r)));
    assert.deepEqual(await h['getGraph']({ payload: { issueKey: 'HID-1' }, context: ctx(READER.accountId) }), { ok: false, error: 'not-found' });
  });

  test('absent when dashboard deps are not supplied', () => {
    assert.equal((resolverHandlers(() => depsFor(store, EDITOR) as unknown as Deps) as Any)['getGraph'], undefined);
  });
});
