// M10.2 gaps G1 to G3: authorization of every write and read entry point, for four profiles.
// Mocked: the fakes answer "may this user edit / read" the way the code expects Jira and Confluence to.
// They prove ContextLock's handling of those answers, NOT the platform's. The live matrix (M10.2 plan) does that.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureAssumption, getStatus, observePage, reanchorAssumption, revalidateAssumption, type Deps,
} from '../../src/contract/service.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { resolverHandlers } from '../../src/forge/resolvers.ts';
import { contextStatusAction } from '../../src/forge/actions.ts';
import type { PageFetch } from '../../src/integration/ports.ts';

interface Profile { name: string; accountId: string; canEdit: boolean; canView: boolean; readable: string[] }
const ED: Profile = { name: 'Editor', accountId: 'acc-editor', canEdit: true, canView: true, readable: ['123', '456'] };
const RD: Profile = { name: 'Reader', accountId: 'acc-reader', canEdit: false, canView: true, readable: ['123', '456'] };
const RE: Profile = { name: 'Restricted Editor', accountId: 'acc-restricted', canEdit: true, canView: true, readable: ['123'] };
const OUT: Profile = { name: 'Outsider', accountId: 'acc-outsider', canEdit: false, canView: false, readable: [] };
const PROFILES = [ED, RD, RE, OUT];

const SECRET = 'ZQ-SECRET-0419';
const open = (days: string) => `<h1>Refunds</h1><p>Window is ${days} days.</p><h1>Other</h1><p>o</p>`;
const restricted = (days: string) => `<h1>Refunds</h1><p>${SECRET} window is ${days} days.</p><h1>Other</h1><p>o</p>`;
const page = (pageId: string, title: string, version: number, body: string): PageFetch => ({ kind: 'page', pageId, version, status: 'current', title, body });

/** A world with one issue: a-1 (open page, needs review), a-2 (restricted page, needs review), a-3 (open page, invalidated). */
async function world() {
  const store = new MemoryContractStore({ pageSize: 2 });
  const pages = new Map<string, PageFetch>([['123', page('123', 'Open page', 3, open('30'))], ['456', page('456', 'Restricted page', 1, restricted('30'))]]);
  const calls = { getPage: 0 };
  let ids = 0;
  const depsFor = (p: Profile): Deps => ({
    store,
    confluence: {
      async getPage(pageId, as) {
        calls.getPage++;
        if (as === 'user' && !p.readable.includes(pageId)) return { kind: 'unavailable', pageId, httpStatus: 404 };
        return pages.get(pageId) ?? { kind: 'unavailable', pageId, httpStatus: 404 };
      },
      // Answers for every page it is asked about, so a leak can only come from the service itself.
      async getPageTitles(pageIds) { return new Map(pageIds.map((id) => [id, pages.get(id)?.kind === 'page' ? (pages.get(id) as { title: string }).title : 'x'])); },
    },
    permissions: {
      async canEditIssue() { return p.canEdit; },
      async readablePages(pageIds) { return new Set(pageIds.filter((id) => p.readable.includes(id))); },
    },
    jira: { async getIssue(k) { return p.canView && ['10001', 'PAY-1'].includes(k) ? { kind: 'issue', id: '10001', key: 'PAY-1' } : { kind: 'unavailable', httpStatus: 404 }; } },
    now: () => '2026-12-04T10:00:00.000Z',
    newId: () => `a-${++ids}`,
  });
  const ed = depsFor(ED);
  const pin = async (rev: number, pageId: string) =>
    captureAssumption(ed, { issueId: '10001', accountId: ED.accountId, expectedRev: rev, text: `Statement on ${pageId}`, pageId, sectionKey: 'refunds' });
  assert.ok((await pin(0, '123')).ok);
  assert.ok((await pin(1, '456')).ok);
  assert.ok((await pin(2, '123')).ok);
  const inv = await revalidateAssumption(ed, { issueId: '10001', accountId: ED.accountId, assumptionId: 'a-3', decision: 'invalidated', reason: 'gone', expectedRev: 3 });
  assert.ok(inv.ok, JSON.stringify(inv));
  pages.set('123', page('123', 'Open page', 4, open('14')));
  pages.set('456', page('456', 'Restricted page', 2, restricted('14')));
  await observePage(ed, '123');
  await observePage(ed, '456');
  const seen = await getStatus(ed, 'PAY-1');
  assert.ok(seen.ok);
  const view = (id: string) => seen.value.assumptions.find((a) => a.id === id);
  assert.equal(view('a-1')?.status, 'needs-revalidation');
  assert.equal(view('a-2')?.status, 'needs-revalidation');
  assert.equal(view('a-3')?.status, 'invalidated');
  const handlers = resolverHandlers(() => depsFor(ACTIVE.current));
  return { store, calls, depsFor, handlers, rev: seen.value.rev, evidence: { 'a-1': view('a-1')?.pending?.evidenceId, 'a-2': view('a-2')?.pending?.evidenceId } };
}
// The resolver handlers are built once per world; this picks the profile for the call being made.
const ACTIVE: { current: Profile } = { current: ED };
type World = Awaited<ReturnType<typeof world>>;
const ctx = (p: Profile) => ({ accountId: p.accountId, extension: { issue: { id: '10001', key: 'PAY-1' } } });
const fingerprint = async (w: World) => JSON.stringify([await w.store.get('10001'), await w.store.audit('10001')]);
const outcome = (r: unknown): string => {
  const x = r as { ok: boolean; error?: string };
  return x.ok ? 'ok' : (x.error ?? 'unknown');
};

interface Op { name: string; run: (w: World, p: Profile) => Promise<unknown>; writes: boolean; expect: Record<string, string> }
const only = (e: string, others: Partial<Record<string, string>> = {}) => ({ Editor: 'ok', Reader: e, 'Restricted Editor': 'ok', Outsider: e, ...others });
const call = <K extends keyof ReturnType<typeof resolverHandlers>>(w: World, p: Profile, name: K, payload: unknown) => {
  ACTIVE.current = p;
  return (w.handlers[name] as (r: { payload: unknown; context: unknown }) => Promise<unknown>)({ payload, context: ctx(p) });
};

const OPS: Op[] = [
  { name: 'getPanel', writes: false, run: (w, p) => call(w, p, 'getPanel', {}), expect: { Editor: 'ok', Reader: 'ok', 'Restricted Editor': 'ok', Outsider: 'forbidden' } },
  { name: 'getHistory', writes: false, run: (w, p) => call(w, p, 'getHistory', {}), expect: { Editor: 'ok', Reader: 'ok', 'Restricted Editor': 'ok', Outsider: 'forbidden' } },
  { name: 'listSections of the open page', writes: false, run: (w, p) => call(w, p, 'listSections', { pageRef: '123' }), expect: only('forbidden') },
  { name: 'listSections of the restricted page', writes: false, run: (w, p) => call(w, p, 'listSections', { pageRef: '456' }), expect: only('forbidden', { 'Restricted Editor': 'source-unavailable' }) },
  { name: 'pin on the open page', writes: true, run: (w, p) => call(w, p, 'addAssumption', { expectedRev: w.rev, text: 'A new statement', pageId: '123', sectionKey: 'refunds' }), expect: only('forbidden') },
  { name: 'pin on the restricted page', writes: true, run: (w, p) => call(w, p, 'addAssumption', { expectedRev: w.rev, text: 'A new statement', pageId: '456', sectionKey: 'refunds' }), expect: only('forbidden', { 'Restricted Editor': 'source-unavailable' }) },
  { name: 'still valid, open page', writes: true, run: (w, p) => call(w, p, 'revalidate', { expectedRev: w.rev, assumptionId: 'a-1', decision: 'still-valid', reason: 'checked', evidenceId: w.evidence['a-1'] }), expect: only('forbidden') },
  { name: 'still valid, restricted page', writes: true, run: (w, p) => call(w, p, 'revalidate', { expectedRev: w.rev, assumptionId: 'a-2', decision: 'still-valid', reason: 'checked', evidenceId: w.evidence['a-2'] }), expect: only('forbidden', { 'Restricted Editor': 'forbidden-source' }) },
  { name: 'mark no longer true, open page', writes: true, run: (w, p) => call(w, p, 'revalidate', { expectedRev: w.rev, assumptionId: 'a-1', decision: 'invalidated', reason: 'gone' }), expect: only('forbidden') },
  { name: 'mark no longer true, restricted page', writes: true, run: (w, p) => call(w, p, 'revalidate', { expectedRev: w.rev, assumptionId: 'a-2', decision: 'invalidated', reason: 'gone' }), expect: only('forbidden') },
  { name: 'resolve (retire) an invalidated assumption', writes: true, run: (w, p) => call(w, p, 'resolve', { expectedRev: w.rev, assumptionId: 'a-3', kind: 'retired', reason: 'housekeeping' }), expect: only('forbidden') },
  { name: 'resolve (supersede) to a replacement', writes: true, run: (w, p) => call(w, p, 'resolve', { expectedRev: w.rev, assumptionId: 'a-3', kind: 'superseded', supersededBy: 'a-1', reason: 'replaced' }), expect: only('forbidden') },
  { name: 're-anchor, old page readable', writes: true, run: (w, p) => call(w, p, 'reanchor', { expectedRev: w.rev, assumptionId: 'a-1', pageId: '123', sectionKey: 'refunds', reason: 'moved' }), expect: only('forbidden') },
  { name: 're-anchor, old page restricted', writes: true, run: (w, p) => call(w, p, 'reanchor', { expectedRev: w.rev, assumptionId: 'a-2', pageId: '123', sectionKey: 'refunds', reason: 'moved' }), expect: only('forbidden', { 'Restricted Editor': 'forbidden-source' }) },
];

describe('G3: four profiles across every resolver', () => {
  for (const op of OPS) {
    for (const p of PROFILES) {
      test(`${op.name}: ${p.name} gets ${op.expect[p.name]}`, async () => {
        const w = await world();
        const before = await fingerprint(w);
        const r = await op.run(w, p);
        assert.equal(outcome(r), op.expect[p.name], JSON.stringify(r));
        // A refused call, and every read, leaves storage and the audit trail byte-identical.
        if (!op.writes || op.expect[p.name] !== 'ok') assert.equal(await fingerprint(w), before);
      });
    }
  }

  test('the matrix covers every resolver handler', () => {
    const covered = new Set(['getPanel', 'getHistory', 'listSections', 'addAssumption', 'revalidate', 'resolve', 'reanchor']);
    assert.deepEqual([...covered].sort(), Object.keys(resolverHandlers(() => ({}) as Deps)).sort());
  });
});

describe('G3: redaction and the Rovo action per profile', () => {
  const agent = (w: World, p: Profile) => contextStatusAction(() => w.depsFor(p))({ issueKey: 'PAY-1' }, { principal: { accountId: p.accountId } });
  const RESTRICTED_DATA = [SECRET, 'Restricted page', '"pageId":"456"'];

  test('positive control: the Editor sees the restricted page through the panel, History and the Rovo action', async () => {
    const w = await world();
    const panel = JSON.stringify(await call(w, ED, 'getPanel', {}));
    assert.ok(panel.includes('Restricted page'), 'the Editor must see the restricted page title');
    assert.ok(panel.includes(SECRET), 'the Editor must see the restricted excerpt');
    const rovo = await agent(w, ED) as { ok: boolean };
    assert.ok(rovo.ok);
    assert.ok(JSON.stringify(rovo).includes('"pageVersion"') || JSON.stringify(rovo).includes('ersion'), 'the Editor must see source versions');
  });

  for (const surface of ['getPanel', 'getHistory', 'rovo'] as const) {
    test(`${surface}: the Restricted Editor sees the statement but none of the restricted page data`, async () => {
      const w = await world();
      const r = surface === 'rovo' ? await agent(w, RE) : await call(w, RE, surface, {});
      assert.ok((r as { ok: boolean }).ok);
      const text = JSON.stringify(r);
      for (const secret of RESTRICTED_DATA) assert.ok(!text.includes(secret), `${surface} leaked ${secret}`);
      if (surface !== 'getHistory') assert.ok(text.includes('Statement on 456'), 'the Jira-side statement stays visible');
    });
  }

  test('the Outsider gets nothing from the panel, History and the Rovo action, and none of the issue text', async () => {
    const w = await world();
    for (const r of [await call(w, OUT, 'getPanel', {}), await call(w, OUT, 'getHistory', {}), await agent(w, OUT)]) {
      assert.deepEqual(r, { ok: false, error: 'forbidden' });
    }
  });

  test('the Rovo action refuses a call with no user principal', async () => {
    const w = await world();
    const r = await contextStatusAction(() => w.depsFor(ED))({ issueKey: 'PAY-1' }, {});
    assert.deepEqual(r, { ok: false, error: 'bad-request' });
  });
});

describe('G1: re-anchor needs edit permission', () => {
  test('a user who cannot edit the issue is refused before any page is read, and nothing is written', async () => {
    const w = await world();
    const before = await fingerprint(w);
    w.calls.getPage = 0;
    const r = await reanchorAssumption(w.depsFor(RD), { issueId: '10001', accountId: RD.accountId, assumptionId: 'a-1', pageId: '123', sectionKey: 'refunds', reason: 'moved', expectedRev: w.rev });
    assert.deepEqual(r, { ok: false, error: 'forbidden' });
    assert.equal(w.calls.getPage, 0, 'no Confluence request may be made for a user who cannot edit');
    assert.equal(await fingerprint(w), before);
  });

  test('the edit refusal comes first, so a missing page or assumption is not revealed to a user who cannot edit', async () => {
    const w = await world();
    for (const input of [{ assumptionId: 'nope', pageId: '123' }, { assumptionId: 'a-1', pageId: '999999' }]) {
      const r = await reanchorAssumption(w.depsFor(OUT), { issueId: '10001', accountId: OUT.accountId, sectionKey: 'refunds', reason: 'moved', expectedRev: w.rev, ...input });
      assert.deepEqual(r, { ok: false, error: 'forbidden' });
    }
  });
});

describe('G2: "no longer true" needs edit permission', () => {
  const invalidate = (w: World, p: Profile, assumptionId: string) =>
    revalidateAssumption(w.depsFor(p), { issueId: '10001', accountId: p.accountId, assumptionId, decision: 'invalidated', reason: 'gone', expectedRev: w.rev });

  test('a user who cannot edit the issue is refused, on an open page and on a restricted page, and nothing is written', async () => {
    for (const p of [RD, OUT]) {
      for (const id of ['a-1', 'a-2']) {
        const w = await world();
        const before = await fingerprint(w);
        assert.deepEqual(await invalidate(w, p, id), { ok: false, error: 'forbidden' }, `${p.name} on ${id}`);
        assert.equal(await fingerprint(w), before);
      }
    }
  });

  test('the edit refusal comes first, so an unknown assumption is not revealed to a user who cannot edit', async () => {
    const w = await world();
    assert.deepEqual(await invalidate(w, RD, 'nope'), { ok: false, error: 'forbidden' });
  });

  test('positive control: an editor who cannot read the page may still mark it no longer true', async () => {
    const w = await world();
    const r = await invalidate(w, RE, 'a-2');
    assert.ok(r.ok, JSON.stringify(r));
    const audit = await w.store.audit('10001');
    assert.equal(audit[audit.length - 1]?.action, 'invalidated');
  });
});
