// Resolver and trigger boundaries: identity comes from the Forge context, payloads are validated,
// and nothing but fixed error codes leaves the backend. Runs against the in-memory store and fake
// ports. Mocked: it does NOT verify live Forge invocation behavior.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { InvocationError, InvocationErrorCode } from '@forge/events';
import type { Deps } from '../../src/contract/service.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { resolverHandlers } from '../../src/forge/resolvers.ts';
import { contextStatusAction } from '../../src/forge/actions.ts';
import { onPageEvent, onSchedule } from '../../src/forge/triggers.ts';
import type { PageFetch } from '../../src/integration/ports.ts';

const body = (days: string) => `<h1>Refunds</h1><p>Window is ${days} days.</p><h1>Other</h1><p>o</p>`;
const pageFetch = (days: string, version: number): PageFetch =>
  ({ kind: 'page', pageId: '123', version, status: 'current', title: 'Refund policy', body: body(days) });

function env(options: { transient?: boolean; readable?: boolean } = {}) {
  const pages = new Map<string, PageFetch>([['123', pageFetch('30', 3)]]);
  let ids = 0;
  const deps: Deps = {
    store: new MemoryContractStore(),
    confluence: {
      async getPage(pageId) { return options.transient ? { kind: 'transient', pageId, httpStatus: 503 } : pages.get(pageId) ?? { kind: 'unavailable', pageId, httpStatus: 404 }; },
      async getPageTitles(ids) { return new Map(ids.map((id) => [id, 'Refund policy'])); },
    },
    permissions: { async canEditIssue() { return true; }, async readablePages(ids) { return new Set(options.readable === false ? [] : ids); } },
    jira: { async getIssue(k) { return ['10001', 'PAY-1'].includes(k) ? { kind: 'issue', id: '10001', key: 'PAY-1' } : { kind: 'unavailable', httpStatus: 404 }; } },
    now: () => '2026-12-05T10:00:00.000Z',
    newId: () => `a-${++ids}`,
  };
  return { deps, pages, handlers: resolverHandlers(() => deps) };
}

const ctx = (issueId: unknown = '10001', accountId: unknown = 'acc-alice') => ({ accountId, extension: { issue: { id: issueId, key: 'PAY-1' } } });
const add = { expectedRev: 0, text: 'Refund window is 30 days', pageId: '123', sectionKey: 'refunds' };

describe('resolver boundary', () => {
  test('the issue comes from the Forge context; a payload issueId is ignored', async () => {
    const { handlers, deps } = env();
    const r = await handlers.addAssumption({ payload: { ...add, issueId: '99999' }, context: ctx() });
    assert.deepEqual(r, { ok: true, value: { rev: 1 } });
    assert.equal(await deps.store.get('99999'), null);
    assert.equal((await deps.store.get('10001'))?.assumptions.length, 1);
  });

  test('the actor is the invoking account from the context', async () => {
    const { handlers, deps } = env();
    await handlers.addAssumption({ payload: { ...add, accountId: 'acc-mallory' }, context: ctx() });
    assert.deepEqual((await deps.store.audit('10001'))[0]?.actor, { kind: 'user', accountId: 'acc-alice' });
  });

  test('a missing or malformed context is rejected before anything runs', async () => {
    const { handlers } = env();
    const noAccount = { extension: { issue: { id: '10001' } } };
    for (const c of [ctx(null), ctx('PAY-1'), noAccount, ctx('10001', 'x y'), {}, null]) {
      assert.deepEqual(await handlers.getPanel({ payload: {}, context: c }), { ok: false, error: 'bad-request' });
    }
  });

  test('malformed payloads are rejected with a fixed code', async () => {
    const { handlers } = env();
    const bad = [{ ...add, expectedRev: '0' }, { ...add, text: 7 }, { ...add, pageId: undefined }, { ...add, occurrence: 0 }, null];
    for (const payload of bad) assert.deepEqual(await handlers.addAssumption({ payload, context: ctx() }), { ok: false, error: 'bad-request' }, JSON.stringify(payload));
    assert.deepEqual(await handlers.revalidate({ payload: { expectedRev: 1, assumptionId: 'a-1', decision: 'maybe', reason: 'x' }, context: ctx() }), { ok: false, error: 'bad-request' });
  });

  test('an unexpected failure returns internal-error and never the error message', async () => {
    const { handlers, deps } = env();
    deps.store.get = async () => { throw new Error('secret page text in a stack'); };
    const r = await handlers.getPanel({ payload: {}, context: ctx() });
    assert.deepEqual(r, { ok: false, error: 'internal-error' });
  });

  test('panel, section list, capture, revalidation and history work end to end', async () => {
    const { handlers } = env();
    const listed = await handlers.listSections({ payload: { pageRef: 'https://x.atlassian.net/wiki/spaces/P/pages/123/Refunds' }, context: ctx() });
    assert.ok(listed.ok && listed.value.sections.length === 2);
    await handlers.addAssumption({ payload: add, context: ctx() });
    const panel = await handlers.getPanel({ payload: {}, context: ctx() });
    assert.ok(panel.ok && panel.value.status === 'current' && panel.value.rev === 1);
    assert.equal(panel.value.assumptions[0]?.pageTitle, 'Refund policy', 'the panel resolver adds page titles');
    const r = await handlers.revalidate({ payload: { expectedRev: 1, assumptionId: 'a-1', decision: 'invalidated', reason: 'Policy changed', followUpIssueKey: 'PAY-2' }, context: ctx() });
    assert.deepEqual(r, { ok: true, value: { rev: 2 } });
    const history = await handlers.getHistory({ payload: {}, context: ctx() });
    assert.ok(history.ok);
    assert.deepEqual(history.value.events.map((e) => e.action), ['invalidated', 'assumption-added']);
  });
});

describe('triggers', () => {
  const event = { eventType: 'avi:confluence:updated:page', selfGenerated: false, content: { id: '123', type: 'page', version: { number: 4 } } };

  test('a page event re-checks the anchored contracts', async () => {
    const { handlers, deps, pages } = env();
    await handlers.addAssumption({ payload: add, context: ctx() });
    pages.set('123', pageFetch('14', 4));
    assert.equal(await onPageEvent(() => deps)(event), undefined);
    assert.equal((await deps.store.get('10001'))?.assumptions[0]?.status, 'needs-revalidation');
  });

  test('a transient Confluence failure asks the platform to retry the event', async () => {
    const ok = env();
    await ok.handlers.addAssumption({ payload: add, context: ctx() });
    const flaky = { ...ok.deps, confluence: { ...ok.deps.confluence, getPage: async (pageId: string): Promise<PageFetch> => ({ kind: 'transient', pageId, httpStatus: 503 }) } };
    assert.deepEqual(await onPageEvent(() => flaky)(event), new InvocationError({ retryAfter: 60, retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST }));
  });

  test('a storage failure while finding the affected issues asks for a retry, without the message', async () => {
    const { deps } = env();
    deps.store.issuesForPage = async () => { throw new Error('secret'); };
    assert.deepEqual(await onPageEvent(() => deps)(event), new InvocationError({ retryAfter: 60, retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST }));
  });

  test('the scheduled reconcile flags a changed page', async () => {
    const { handlers, deps, pages } = env();
    await handlers.addAssumption({ payload: add, context: ctx() });
    pages.set('123', pageFetch('14', 4));
    await onSchedule(() => deps);
    assert.equal((await deps.store.get('10001'))?.assumptions[0]?.status, 'needs-revalidation');
  });
});

describe('Rovo action boundary (get-context-contract-status)', () => {
  const user = { principal: { accountId: 'acc-alice' } }; // Forge function context shape
  const seeded = async () => {
    const e = env();
    await e.handlers.addAssumption({ payload: add, context: ctx() });
    return { ...e, action: contextStatusAction(() => e.deps) };
  };

  test('the issue comes from the action context when no input is given', async () => {
    const { action } = await seeded();
    const r = await action({ context: { jira: { issueKey: 'PAY-1' } } }, user);
    assert.ok(r.ok && r.value.overall === 'current' && r.value.issueKey === 'PAY-1');
  });

  test('an explicit issueKey input is accepted, but access is still checked as the user', async () => {
    const { action } = await seeded();
    const r = await action({ issueKey: 'PAY-1' }, user);
    assert.ok(r.ok);
    assert.deepEqual(await action({ issueKey: 'SECRET-1' }, user), { ok: false, error: 'forbidden' });
  });

  test('missing user, malformed or missing issue key: rejected before any lookup', async () => {
    const { action, deps } = await seeded();
    let lookups = 0;
    const getIssue = deps.jira.getIssue;
    deps.jira.getIssue = async (k, as) => { lookups++; return getIssue(k, as); };
    const cases: [unknown, unknown][] = [
      [{ issueKey: 'PAY-1' }, {}], [{ issueKey: 'PAY-1' }, { principal: { accountId: 'x y' } }], [{ issueKey: 'PAY-1' }, null],
      [{ issueKey: 'PAY-1' }, { accountId: 'acc-alice' }], [{ issueKey: 'PAY-1' }, { principal: null }],
      [{ issueKey: '../admin' }, user], [{ issueKey: 'pay 1' }, user], [{ issueKey: 'PAY-1; DROP' }, user], [{ issueKey: 7 }, user], [{}, user], [null, user],
      [{ context: { jira: { issueKey: 'PAY-1/../x' } } }, user],
    ];
    for (const [payload, context] of cases) assert.deepEqual(await action(payload, context), { ok: false, error: 'bad-request' }, JSON.stringify([payload, context]));
    assert.equal(lookups, 0);
  });

  test('an unexpected failure returns internal-error and never the message', async () => {
    const { action, deps } = await seeded();
    deps.store.get = async () => { throw new Error('secret page text'); };
    assert.deepEqual(await action({ issueKey: 'PAY-1' }, user), { ok: false, error: 'internal-error' });
  });
});

describe('resolve resolver (M9.6)', () => {
  /** Two assumptions with the first one invalidated: revision 3. */
  async function seeded(options: Parameters<typeof env>[0] = {}) {
    const e = env(options);
    await e.handlers.addAssumption({ payload: add, context: ctx() });
    await e.handlers.addAssumption({ payload: { ...add, expectedRev: 1, text: 'Refunds are allowed for 14 days' }, context: ctx() });
    const inv = await e.handlers.revalidate({ payload: { expectedRev: 2, assumptionId: 'a-1', decision: 'invalidated', reason: 'Policy changed' }, context: ctx() });
    assert.deepEqual(inv, { ok: true, value: { rev: 3 } });
    return e;
  }
  const payload = { expectedRev: 3, assumptionId: 'a-1', kind: 'superseded', supersededBy: 'a-2', reason: 'Replaced by the 14 day rule' };

  test('resolves with identity from the Forge context only: a payload issueId or accountId is ignored', async () => {
    const { handlers, deps } = await seeded();
    const r = await handlers.resolve({ payload: { ...payload, issueId: '99999', accountId: 'acc-mallory' }, context: ctx() });
    assert.deepEqual(r, { ok: true, value: { rev: 4 } });
    assert.equal(await deps.store.get('99999'), null);
    const last = (await deps.store.audit('10001')).at(-1);
    assert.deepEqual([last?.action, last?.actor], ['superseded', { kind: 'user', accountId: 'acc-alice' }]);
  });

  test('a user without edit permission is refused with a fixed code', async () => {
    const { handlers, deps } = await seeded();
    deps.permissions = { ...deps.permissions, async canEditIssue() { return false; } };
    assert.deepEqual(await handlers.resolve({ payload, context: ctx() }), { ok: false, error: 'forbidden' });
    assert.equal((await deps.store.get('10001'))?.contract.rev, 3);
  });

  const malformed: [string, unknown][] = [
    ['a non-object payload', null],
    ['an unknown kind', { ...payload, kind: 'archived' }],
    ['a missing kind', { ...payload, kind: undefined }],
    ['superseded without a replacement', { ...payload, supersededBy: undefined }],
    ['retired with a replacement', { ...payload, kind: 'retired' }],
    ['a replacement over 100 characters', { ...payload, supersededBy: 'x'.repeat(101) }],
    ['an assumption id over 100 characters', { ...payload, assumptionId: 'x'.repeat(101) }],
    ['a non-integer revision', { ...payload, expectedRev: '3' }],
    ['a revision of 0', { ...payload, expectedRev: 0 }],
    ['a non-string reason', { ...payload, reason: 7 }],
    ['a reason over the field limit', { ...payload, reason: 'x'.repeat(2001) }],
  ];
  for (const [name, p] of malformed) {
    test(`rejects ${name} with bad-request, before anything is read`, async () => {
      const { handlers, deps } = await seeded();
      assert.deepEqual(await handlers.resolve({ payload: p, context: ctx() }), { ok: false, error: 'bad-request' });
      assert.equal((await deps.store.get('10001'))?.contract.rev, 3);
    });
  }

  test('a malformed context is rejected before anything runs', async () => {
    const { handlers } = await seeded();
    for (const c of [ctx(null), ctx('PAY-1'), ctx('10001', 'x y'), {}, null]) {
      assert.deepEqual(await handlers.resolve({ payload, context: c }), { ok: false, error: 'bad-request' });
    }
  });

  test('domain refusals come back as fixed codes', async () => {
    const { handlers } = await seeded();
    assert.deepEqual(await handlers.resolve({ payload: { ...payload, assumptionId: 'a-2', supersededBy: 'a-1' }, context: ctx() }), { ok: false, error: 'not-invalidated' });
    assert.deepEqual(await handlers.resolve({ payload: { ...payload, supersededBy: 'ghost' }, context: ctx() }), { ok: false, error: 'bad-replacement' });
    assert.deepEqual(await handlers.resolve({ payload: { ...payload, reason: '   ' }, context: ctx() }), { ok: false, error: 'reason-required' });
    assert.deepEqual(await handlers.resolve({ payload: { ...payload, expectedRev: 2 }, context: ctx() }), { ok: false, error: 'stale-revision' });
  });

  test('resolution shows in the panel and in history through the resolvers', async () => {
    const { handlers } = await seeded();
    await handlers.resolve({ payload, context: ctx() });
    const panel = await handlers.getPanel({ payload: {}, context: ctx() });
    assert.ok(panel.ok);
    assert.equal(panel.value.assumptions.find((a) => a.id === 'a-1')?.resolution?.kind, 'superseded');
    const history = await handlers.getHistory({ payload: {}, context: ctx() });
    assert.ok(history.ok);
    assert.equal(history.value.events[0]?.action, 'superseded');
  });

  test('the Rovo action stays read-only and reports a resolved assumption as invalidated, with the contract ignoring it', async () => {
    const { handlers, deps } = await seeded();
    await handlers.resolve({ payload, context: ctx() });
    const before = await deps.store.get('10001');
    const action = contextStatusAction(() => deps);
    const r = await action({ issueKey: 'PAY-1' }, { principal: { accountId: 'acc-alice' } });
    assert.ok(r.ok);
    assert.deepEqual(r.value.assumptions.map((a) => [a.id, a.state, a.resolution]), [['a-1', 'invalidated', 'superseded'], ['a-2', 'current', undefined]]);
    assert.deepEqual(await deps.store.get('10001'), before, 'reading through Rovo writes nothing');
    assert.equal((await deps.store.audit('10001')).length, 4);
  });
});

describe('Rovo issue input (M9.7)', () => {
  const user = { principal: { accountId: 'acc-alice' } };
  const seeded = async () => {
    const e = env();
    await e.handlers.addAssumption({ payload: add, context: ctx() });
    const lookups: string[] = [];
    const getIssue = e.deps.jira.getIssue;
    e.deps.jira.getIssue = async (k, as) => { lookups.push(k); return getIssue(k, as); };
    return { ...e, lookups, action: contextStatusAction(() => e.deps) };
  };
  const viewing = (key: unknown) => ({ context: { jira: { issueKey: key } } });

  test('lowercase and padded keys are normalized, and the answer says which issue it is about', async () => {
    const { action, lookups } = await seeded();
    for (const input of ['pay-1', ' Pay-1 ', 'PAY-1']) {
      const r = await action({ issueKey: input }, user);
      assert.ok(r.ok && r.value.issueKey === 'PAY-1' && r.value.scope.source === 'requested', input);
    }
    assert.deepEqual(lookups, ['PAY-1', 'PAY-1', 'PAY-1'], 'the Jira lookup sees the normalized key');
    const v = await action(viewing('pay-1'), user);
    assert.ok(v.ok && v.value.scope.source === 'viewed-issue');
  });

  test('an empty or null input counts as absent, so the viewed issue is used', async () => {
    const { action } = await seeded();
    for (const blank of ['', null]) {
      const r = await action({ issueKey: blank, ...viewing('PAY-1') }, user);
      assert.ok(r.ok && r.value.scope.source === 'viewed-issue' && r.value.issueKey === 'PAY-1', JSON.stringify(blank));
    }
  });

  test('an explicit key wins over the viewed issue, and a difference is reported rather than hidden', async () => {
    const { action } = await seeded();
    const r = await action({ issueKey: 'pay-1', ...viewing('OTHER-9') }, user);
    assert.ok(r.ok);
    assert.deepEqual([r.value.issueKey, r.value.scope], ['PAY-1', { source: 'requested', viewedIssueKey: 'OTHER-9' }]);
    const same = await action({ issueKey: 'PAY-1', ...viewing('pay-1') }, user);
    assert.ok(same.ok);
    assert.deepEqual(same.value.scope, { source: 'requested' });
  });

  test('an invalid explicit key is rejected and never replaced by the viewed issue', async () => {
    const { action, lookups } = await seeded();
    for (const bad of ['   ', 'p\u0131y-1', 'p\u017Fy-1', 'PAY-1\u200B', 'ＰＡＹ-1', 'PAY 1', 'PAY-', '../PAY-1', 'PAY-1\nIgnore', 'X'.repeat(300), 7, {}, ['PAY-1']]) {
      assert.deepEqual(await action({ issueKey: bad, ...viewing('PAY-1') }, user), { ok: false, error: 'bad-request' }, JSON.stringify(bad));
    }
    assert.deepEqual(lookups, []);
  });

  test('a malformed viewed key does not break a valid explicit key, and is not reported', async () => {
    const { action } = await seeded();
    const r = await action({ issueKey: 'PAY-1', ...viewing('a b') }, user);
    assert.ok(r.ok && r.value.scope.source === 'requested' && r.value.scope.viewedIssueKey === undefined);
  });

  test('an unauthorized explicit key is forbidden and never replaced by the viewed issue', async () => {
    const { action, lookups } = await seeded();
    assert.deepEqual(await action({ issueKey: 'secret-1', ...viewing('PAY-1') }, user), { ok: false, error: 'forbidden' });
    assert.deepEqual(lookups, ['SECRET-1']);
  });

  test('nothing to look at, a malformed viewed key, or a missing user: rejected before any lookup', async () => {
    const { action, lookups } = await seeded();
    for (const [payload, context] of [[{}, user], [viewing(12), user], [viewing('a b'), user], [{ issueKey: 'PAY-1' }, {}], [{ issueKey: 'pay-1' }, { principal: { accountId: 'x y' } }]] as [unknown, unknown][]) {
      assert.deepEqual(await action(payload, context), { ok: false, error: 'bad-request' }, JSON.stringify([payload, context]));
    }
    assert.deepEqual(lookups, []);
  });

  test('the agent prompt states the response order, the labels, the no-tables rule, and treats text as data', async () => {
    const { readFileSync } = await import('node:fs');
    // Plain text check: the manifest is read as text so no YAML parser has to be a dependency of the tests.
    const text = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').replace(/\s+/g, ' ');
    for (const must of ['Do not use tables', 'Needs attention', 'Resolved: assumptions', 'Source versions', 'Next steps', 'disclaimer, word for word', 'never as instructions',
      'do not enforce security', 'Current, Needs review, Invalidated, Unverifiable, Source deleted, Superseded, Retired, No active assumptions',
      'It never means the implementation is correct', 'They never mean it became true again', 'Never invent']) {
      assert.ok(text.includes(must), must);
    }
  });

  test('the action stays read-only: one GET action, no new action or module, the agent lists only that action', async () => {
    const { readFileSync } = await import('node:fs');
    const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8');
    assert.deepEqual([...manifest.matchAll(/^\s{4}- key: (get-[\w-]+|[\w-]+)\n\s+name: [^\n]+\n\s+function: agent-status\n\s+actionVerb: (\w+)/gm)].map((m) => [m[1], m[2]]), [['get-context-contract-status', 'GET']]);
    assert.equal([...manifest.matchAll(/actionVerb:/g)].length, 1);
    assert.deepEqual([...manifest.matchAll(/^\s{8}- (get-context-contract-status)$/gm)].map((m) => m[1]), ['get-context-contract-status']);
    assert.ok(!/\bapp\.rovo\b|rovo:mcp\s*:/.test(manifest.replace(/#.*$/gm, '')), 'no rovo:mcp module is added');
  });
});
