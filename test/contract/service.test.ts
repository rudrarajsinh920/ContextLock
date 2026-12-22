// Service orchestration against fakes: in-memory store, fake Confluence, fake permissions.
// These are mocked tests. They check ContextLock's own logic, NOT live Forge behavior.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addAssumption } from '../../src/contract/lifecycle.ts';
import { DISCLAIMER, type Change } from '../../src/contract/model.ts';
import {
  captureAssumption, getAuditView, getPanelView, getStatus, handlePageEvent, listSections, observePage, parsePageRef, reanchorAssumption, reconcile,
  revalidateAssumption, type Deps,
} from '../../src/contract/service.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { getContextContractStatus } from '../../src/contract/agent.ts';
import type { PageFetch } from '../../src/integration/ports.ts';
import { capture } from '../../src/anchoring/anchor.ts';

const body = (days: string) => `<h1>Refunds</h1><p>Window is ${days} days.</p><h1>Other</h1><p>o</p>`;
const pageFetch = (days: string, version: number, status: 'current' | 'trashed' = 'current'): PageFetch =>
  ({ kind: 'page', pageId: '123', version, status, title: 'Refund policy', body: body(days) });

function setup(options: { canEdit?: boolean; canView?: boolean; readable?: string[]; store?: MemoryContractStore; titles?: Map<string, string> } = {}) {
  const pages = new Map<string, PageFetch>([['123', pageFetch('30', 3)]]);
  const titleCalls: { ids: string[]; as: string }[] = [];
  const userPages = new Map<string, PageFetch>();
  let ids = 0;
  const store = options.store ?? new MemoryContractStore({ pageSize: 2 });
  const deps: Deps = {
    store,
    confluence: {
      async getPage(pageId, as) {
        return (as === 'user' ? userPages.get(pageId) : undefined) ?? pages.get(pageId) ?? { kind: 'unavailable', pageId, httpStatus: 404 };
      },
      // Returns titles whatever it is asked, so tests prove the service itself withholds them.
      async getPageTitles(pageIds, as) {
        titleCalls.push({ ids: pageIds, as });
        return options.titles ?? new Map([['123', 'Refund policy']]);
      },
    },
    permissions: {
      async canEditIssue() { return options.canEdit ?? true; },
      async readablePages(pageIds) { return new Set(pageIds.filter((p) => (options.readable ?? ['123']).includes(p))); },
    },
    jira: {
      // GET /rest/api/3/issue/{key} as the user: 404 when missing or not viewable.
      async getIssue(keyOrId) {
        if (options.canView === false || !['10001', 'PAY-1', 'PAY-2'].includes(keyOrId)) return { kind: 'unavailable', httpStatus: 404 };
        return keyOrId === 'PAY-2' ? { kind: 'issue', id: '10002', key: 'PAY-2' } : { kind: 'issue', id: '10001', key: 'PAY-1' };
      },
    },
    now: () => '2026-12-04T10:00:00.000Z',
    newId: () => `a-${++ids}`,
  };
  return { deps, store, pages, userPages, titleCalls };
}

async function captured(options: Parameters<typeof setup>[0] = {}) {
  const env = setup(options);
  const r = await captureAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', expectedRev: 0, text: 'Refund window is 30 days', pageId: '123', sectionKey: 'refunds' });
  assert.ok(r.ok, JSON.stringify(r));
  return env;
}

const updated = { eventType: 'avi:confluence:updated:page', selfGenerated: false, content: { id: '123', type: 'page', version: { number: 4 } } };

describe('capture', () => {
  test('captures as the user and stores revision 1', async () => {
    const { store } = await captured();
    assert.equal((await store.get('10001'))?.contract.rev, 1);
  });

  test('permission failure: a user who cannot edit the issue writes nothing', async () => {
    const { deps, store } = setup({ canEdit: false });
    const r = await captureAssumption(deps, { issueId: '10001', accountId: 'acc-x', expectedRev: 0, text: 't', pageId: '123', sectionKey: 'refunds' });
    assert.deepEqual(r, { ok: false, error: 'forbidden' });
    assert.equal(await store.get('10001'), null);
    assert.deepEqual(await store.audit('10001'), []);
  });

  test('a page the user cannot read cannot be anchored, even if the app could read it', async () => {
    const { deps, store, userPages } = setup();
    userPages.set('123', { kind: 'unavailable', pageId: '123', httpStatus: 404 });
    const r = await captureAssumption(deps, { issueId: '10001', accountId: 'acc-x', expectedRev: 0, text: 't', pageId: '123', sectionKey: 'refunds' });
    assert.deepEqual(r, { ok: false, error: 'source-unavailable' });
    assert.equal(await store.get('10001'), null);
  });

  test('a missing section is reported, not anchored to the page', async () => {
    const { deps } = setup();
    const r = await captureAssumption(deps, { issueId: '10001', accountId: 'acc-x', expectedRev: 0, text: 't', pageId: '123', sectionKey: 'nope' });
    assert.deepEqual(r, { ok: false, error: 'section-not-found' });
  });

  test('without a section key it anchors the whole page', async () => {
    const { deps, store } = setup();
    const r = await captureAssumption(deps, { issueId: '10001', accountId: 'acc-x', expectedRev: 0, text: 't', pageId: '123' });
    assert.ok(r.ok);
    assert.equal((await store.get('10001'))?.assumptions[0]?.source.anchor.scope, 'page');
  });
});

describe('detection through events', () => {
  test('a section edit flags the assumption', async () => {
    const { deps, store, pages } = await captured();
    pages.set('123', pageFetch('14', 4));
    const r = await handlePageEvent(deps, updated);
    assert.deepEqual(r.committed, ['10001']);
    assert.equal((await store.get('10001'))?.assumptions[0]?.status, 'needs-revalidation');
  });

  test('duplicate events: the second one writes nothing', async () => {
    const { deps, store, pages } = await captured();
    pages.set('123', pageFetch('14', 4));
    await handlePageEvent(deps, updated);
    const rev = (await store.get('10001'))?.contract.rev;
    const auditLength = (await store.audit('10001')).length;
    const again = await handlePageEvent(deps, updated);
    assert.deepEqual(again.committed, []);
    assert.deepEqual(again.unchanged, ['10001']);
    assert.equal((await store.get('10001'))?.contract.rev, rev);
    assert.equal((await store.audit('10001')).length, auditLength);
  });

  test('an ignored event type does nothing', async () => {
    const { deps } = await captured();
    assert.deepEqual(await handlePageEvent(deps, { ...updated, eventType: 'avi:confluence:viewed:page' }), { committed: [], unchanged: [], retry: [], failed: [] });
  });

  test('missing source: a 404 makes the assumption unverifiable, never current', async () => {
    const { deps, store, pages } = await captured();
    pages.delete('123');
    await observePage(deps, '123');
    assert.equal((await store.get('10001'))?.assumptions[0]?.status, 'unverifiable');
    const status = await getStatus(deps, '10001');
    assert.ok(status.ok);
    assert.equal(status.value.status, 'unverifiable');
  });

  test('a trashed page marks the source deleted', async () => {
    const { deps, store, pages } = await captured();
    pages.set('123', pageFetch('30', 4, 'trashed'));
    await observePage(deps, '123');
    assert.equal((await store.get('10001'))?.assumptions[0]?.status, 'source-deleted');
  });

  test('a transient fetch error writes nothing and asks for a retry', async () => {
    const { deps, store, pages } = await captured();
    pages.set('123', { kind: 'transient', pageId: '123', httpStatus: 503 });
    const r = await observePage(deps, '123');
    assert.deepEqual(r.retry, ['10001']);
    assert.equal((await store.get('10001'))?.assumptions[0]?.status, 'current');
  });

  test('every issue on the page is checked, across result pages', async () => {
    const env = await captured();
    for (const issueId of ['10002', '10003']) {
      const r = await captureAssumption(env.deps, { issueId, accountId: 'acc-alice', expectedRev: 0, text: 't', pageId: '123', sectionKey: 'refunds' });
      assert.ok(r.ok);
    }
    env.pages.set('123', pageFetch('14', 4));
    const r = await observePage(env.deps, '123');
    assert.deepEqual(r.committed.sort(), ['10001', '10002', '10003']);
  });

  test('a corrupted record is reported as failed, never as unchanged', async () => {
    const { deps, store, pages } = await captured();
    const stored = (await store.get('10001'))!.assumptions[0]!;
    store.writeRaw('assumption', '10001:a-1', JSON.stringify({ ...stored, source: { ...stored.source, anchor: { ...stored.source.anchor, hash: 'bad' } } }));
    pages.set('123', pageFetch('14', 4));
    const r = await observePage(deps, '123');
    assert.deepEqual(r.failed, ['10001']);
    assert.deepEqual(r.unchanged, []);
  });
});

describe('stale revisions', () => {
  test('a system commit that loses a race reloads and reapplies', async () => {
    // Bob adds an assumption between the event handler's read and its commit.
    class RacingStore extends MemoryContractStore {
      racesLeft = 1;
      override async commit(change: Change) {
        if (this.racesLeft > 0 && change.audit[0]?.actor.kind === 'system') {
          this.racesLeft--;
          const snap = (await this.get(change.issueId))!;
          const bob = addAssumption(snap, {
            id: 'b-1', text: 'Bob', actor: { kind: 'user', accountId: 'acc-bob' }, expectedRev: snap.contract.rev,
            source: { kind: 'confluence-page', pageId: '555', pageVersion: 1, anchor: capture('<h1>B</h1><p>b</p>', 'b') },
          }, 'now');
          assert.ok(bob.ok);
          await super.commit(bob.value);
        }
        return super.commit(change);
      }
    }
    const { deps, store, pages } = await captured({ store: new RacingStore({ pageSize: 2 }) });
    pages.set('123', pageFetch('14', 4));
    const r = await observePage(deps, '123');
    assert.deepEqual(r.committed, ['10001']);
    const snap = (await store.get('10001'))!;
    assert.equal(snap.contract.rev, 3);
    assert.deepEqual(snap.assumptions.map((a) => [a.id, a.status]).sort(), [['a-1', 'needs-revalidation'], ['b-1', 'current']]);
  });

  test('retries are bounded: a store that always loses returns a retry signal', async () => {
    class AlwaysStale extends MemoryContractStore {
      override async commit(change: Change) {
        return change.audit[0]?.actor.kind === 'system' ? 'stale-revision' : super.commit(change);
      }
    }
    const { deps, pages } = await captured({ store: new AlwaysStale() });
    pages.set('123', pageFetch('14', 4));
    const r = await observePage(deps, '123');
    assert.deepEqual(r.retry, ['10001']);
    assert.deepEqual(r.committed, []);
  });

  test('a user save with an old revision is rejected so the user can reload', async () => {
    const { deps, pages } = await captured();
    pages.set('123', pageFetch('14', 4));
    await observePage(deps, '123');
    const r = await revalidateAssumption(deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', expectedRev: 1 });
    assert.deepEqual(r, { ok: false, error: 'stale-revision' });
  });
});

describe('revalidation', () => {
  async function flagged() {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    return env;
  }

  test('concurrent revalidation: one save wins, the other is stale', async () => {
    const { deps, store } = await flagged();
    const auditBefore = (await store.audit('10001')).length;
    const shown = await getStatus(deps, 'PAY-1');
    assert.ok(shown.ok);
    const evidenceId = shown.value.assumptions[0]?.pending?.evidenceId;
    const [a, b] = await Promise.all([
      revalidateAssumption(deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', expectedRev: 2, ...(evidenceId ? { evidenceId } : {}) }),
      revalidateAssumption(deps, { issueId: '10001', accountId: 'acc-bob', assumptionId: 'a-1', decision: 'invalidated', reason: 'no', expectedRev: 2 }),
    ]);
    assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
    assert.deepEqual([a, b].find((x) => !x.ok), { ok: false, error: 'stale-revision' });
    assert.equal((await store.audit('10001')).length, auditBefore + 1);
  });

  test('permission failure: a user who cannot read the source page cannot confirm it still valid', async () => {
    const env = await flagged();
    const before = (await env.store.audit('10001')).length;
    const blind = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async () => new Set<string>() } };
    const r = await revalidateAssumption(blind, { issueId: '10001', accountId: 'acc-x', assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', expectedRev: 2 });
    assert.deepEqual(r, { ok: false, error: 'forbidden-source' });
    assert.equal((await env.store.audit('10001')).length, before);
    assert.equal((await env.store.get('10001'))?.contract.rev, 2);
  });

  test('a user who cannot read the source page can still mark it invalidated', async () => {
    const env = await flagged();
    const blind = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async () => new Set<string>() } };
    const r = await revalidateAssumption(blind, { issueId: '10001', accountId: 'acc-x', assumptionId: 'a-1', decision: 'invalidated', reason: 'source gone', expectedRev: 2 });
    assert.ok(r.ok);
  });

  test('permission failure: re-anchoring needs read access to the current source page', async () => {
    const env = await flagged();
    env.pages.set('456', { kind: 'page', pageId: '456', version: 1, status: 'current', title: 'Other', body: body('30') });
    const before = (await env.store.audit('10001')).length;
    const onlyNew = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async (ids: string[]) => new Set(ids.filter((p) => p === '456')) } };
    const r = await reanchorAssumption(onlyNew, { issueId: '10001', accountId: 'acc-x', assumptionId: 'a-1', pageId: '456', sectionKey: 'refunds', reason: 'moved', expectedRev: 2 });
    assert.deepEqual(r, { ok: false, error: 'forbidden-source' });
    assert.equal((await env.store.audit('10001')).length, before);
  });

  test('permission failure: a user who cannot edit the issue cannot revalidate', async () => {
    const env = await flagged();
    const before = (await env.store.audit('10001')).length;
    const denied = { ...env.deps, permissions: { ...env.deps.permissions, canEditIssue: async () => false } };
    const r = await revalidateAssumption(denied, { issueId: '10001', accountId: 'acc-x', assumptionId: 'a-1', decision: 'still-valid', reason: 'ok', expectedRev: 2 });
    assert.deepEqual(r, { ok: false, error: 'forbidden' });
    assert.equal((await env.store.audit('10001')).length, before);
  });
});

describe('status read gate', () => {
  test('a viewer who cannot see the issue gets nothing', async () => {
    const { deps } = await captured({ canView: false });
    assert.deepEqual(await getStatus(deps, '10001'), { ok: false, error: 'forbidden' });
  });

  test('excerpts, diffs and section names of unreadable pages are redacted', async () => {
    const env = await captured({ readable: [] });
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const r = await getStatus(env.deps, '10001');
    assert.ok(r.ok);
    const a = r.value.assumptions[0]!;
    assert.equal(a.redacted, true);
    assert.equal(a.excerpt, undefined);
    assert.equal(a.sectionKey, undefined);
    assert.equal(a.pending?.diff, undefined);
    assert.equal(a.status, 'unverifiable'); // "changed" would reveal an edit to a page the viewer cannot read
  });

  test('unreadable pages also hide versions, change reason and suggestion metadata', async () => {
    const env = await captured({ readable: [] });
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const r = await getStatus(env.deps, '10001');
    assert.ok(r.ok);
    const a = r.value.assumptions[0]!;
    assert.equal(a.pageVersion, undefined);
    assert.equal(a.lastObservedVersion, undefined);
    assert.equal(a.pending, undefined);
  });

  test('a trashed page the viewer cannot read shows as unverifiable, not source-deleted', async () => {
    const env = await captured({ readable: [] });
    env.pages.set('123', pageFetch('30', 4, 'trashed'));
    await observePage(env.deps, '123');
    const r = await getStatus(env.deps, '10001');
    assert.ok(r.ok);
    assert.deepEqual([r.value.assumptions[0]?.status, r.value.status], ['unverifiable', 'unverifiable']);
  });

  test('a readable page shows the diff, and every status carries the disclaimer', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const r = await getStatus(env.deps, '10001');
    assert.ok(r.ok);
    assert.equal(r.value.disclaimer, DISCLAIMER);
    assert.ok(r.value.assumptions[0]?.pending?.diff?.ops.some((o) => o.op === 'insert' && o.text === '14'));
  });

  test('the Rovo action can look an issue up by key; the store stays keyed by issue id', async () => {
    const { deps } = await captured();
    const r = await getStatus(deps, 'PAY-1');
    assert.ok(r.ok);
    assert.deepEqual([r.value.issueId, r.value.issueKey, r.value.status], ['10001', 'PAY-1', 'current']);
  });

  test('an unknown or hidden issue key is forbidden, with no hint which', async () => {
    const { deps } = await captured();
    assert.deepEqual(await getStatus(deps, 'PAY-999'), { ok: false, error: 'forbidden' });
  });

  test('an issue without a contract is empty', async () => {
    const { deps } = setup();
    const r = await getStatus(deps, '10001');
    assert.ok(r.ok);
    assert.equal(r.value.status, 'empty');
  });
});

describe('source selection', () => {
  test('page references: a bare id, a page URL and a pageId query are accepted; anything else is not', () => {
    assert.equal(parsePageRef(' 123 '), '123');
    assert.equal(parsePageRef('https://acme.atlassian.net/wiki/spaces/PAY/pages/98765/Refund+policy'), '98765');
    assert.equal(parsePageRef('https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=4242'), '4242');
    for (const bad of ['', 'abc', '12a', 'https://acme.atlassian.net/wiki/spaces/PAY/overview', '1'.repeat(21)]) {
      assert.equal(parsePageRef(bad), null, bad);
    }
  });

  test('lists the sections of a page the user can read', async () => {
    const { deps } = setup();
    const r = await listSections(deps, { issueId: '10001', pageRef: '123' });
    assert.ok(r.ok);
    assert.equal(r.value.pageId, '123');
    assert.equal(r.value.title, 'Refund policy');
    assert.deepEqual(r.value.sections.map((s) => [s.key, s.occurrence]), [['refunds', 1], ['other', 1]]);
  });

  test('permission failure: listing needs issue edit permission', async () => {
    const { deps } = setup({ canEdit: false });
    assert.deepEqual(await listSections(deps, { issueId: '10001', pageRef: '123' }), { ok: false, error: 'forbidden' });
  });

  test('a missing or unreadable page and a bad reference give fixed errors', async () => {
    const { deps } = setup();
    assert.deepEqual(await listSections(deps, { issueId: '10001', pageRef: '999' }), { ok: false, error: 'source-unavailable' });
    assert.deepEqual(await listSections(deps, { issueId: '10001', pageRef: 'nope' }), { ok: false, error: 'bad-page-reference' });
  });
});

describe('audit history', () => {
  async function history(readable: string[]) {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'invalidated', reason: 'window is now 14 days', expectedRev: 2 });
    const viewer = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async (ids: string[]) => new Set(ids.filter((p) => readable.includes(p))) } };
    return getAuditView(viewer, 'PAY-1');
  }

  test('a viewer who cannot see the issue gets nothing', async () => {
    const { deps } = await captured({ canView: false });
    assert.deepEqual(await getAuditView(deps, '10001'), { ok: false, error: 'forbidden' });
  });

  test('readable source: actions, versions and reasons are shown, newest first; hashes never are', async () => {
    const r = await history(['123']);
    assert.ok(r.ok);
    assert.deepEqual(r.value.events.map((e) => e.action), ['invalidated', 'change-detected', 'assumption-added']);
    assert.equal(r.value.events[0]?.reason, 'window is now 14 days');
    assert.equal(r.value.events[1]?.toVersion, 4);
    assert.ok(r.value.events.every((e) => !('fromHash' in e) && !('toHash' in e)));
  });

  test('unreadable source: system observations are dropped; actions by people stay without reasons or versions', async () => {
    const r = await history([]);
    assert.ok(r.ok);
    // change-detected (and its timestamp) would reveal when a restricted page was edited.
    assert.deepEqual(r.value.events.map((e) => e.action), ['invalidated', 'assumption-added']);
    for (const e of r.value.events) {
      assert.equal(e.redacted, true);
      assert.equal(e.reason, undefined);
      assert.equal(e.fromVersion, undefined);
      assert.equal(e.toVersion, undefined);
    }
    assert.deepEqual(r.value.events[0]?.actor, { kind: 'user', accountId: 'acc-alice' });
  });

  test('every event names its assumption, for readable and unreadable sources alike (the panel shows the text too)', async () => {
    for (const readable of [['123'], []]) {
      const r = await history(readable);
      assert.ok(r.ok);
      assert.ok(r.value.events.length > 0);
      for (const e of r.value.events) assert.equal(e.assumptionText, 'Refund window is 30 days', JSON.stringify(readable));
    }
  });
});

describe('redaction across re-anchoring', () => {
  test('after a re-anchor, events from the previous page are redacted for a viewer of the new page only', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    env.pages.set('456', { kind: 'page', pageId: '456', version: 1, status: 'current', title: 'Other', body: body('14') });
    const both = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async (ids: string[]) => new Set(ids) } };
    const moved = await reanchorAssumption(both, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', pageId: '456', sectionKey: 'refunds', reason: 'old page says 14 days', expectedRev: 2 });
    assert.ok(moved.ok, JSON.stringify(moved));
    const onlyNew = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async (ids: string[]) => new Set(ids.filter((p) => p === '456')) } };
    const r = await getAuditView(onlyNew, 'PAY-1');
    assert.ok(r.ok);
    assert.deepEqual(r.value.events.map((e) => [e.action, e.redacted]), [['re-anchored', true], ['assumption-added', true]]);
    assert.ok(r.value.events.every((e) => e.reason === undefined && e.toVersion === undefined));
  });
});

describe('confirmation redaction', () => {
  test('a "confirmed still valid" event is hidden from viewers who cannot read the source', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const shown = await getStatus(env.deps, 'PAY-1');
    assert.ok(shown.ok);
    const evidenceId = shown.value.assumptions[0]?.pending?.evidenceId;
    const ok = await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'still-valid', reason: 'fine', expectedRev: 2, ...(evidenceId ? { evidenceId } : {}) });
    assert.ok(ok.ok, JSON.stringify(ok));
    const blind = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async () => new Set<string>() } };
    const r = await getAuditView(blind, 'PAY-1');
    assert.ok(r.ok);
    assert.deepEqual(r.value.events.map((e) => e.action), ['assumption-added']);
  });
});

describe('status redaction', () => {
  test('a viewer who cannot read the source sees unverifiable, not needs-revalidation, and no page id', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const blind = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async () => new Set<string>() } };
    const r = await getStatus(blind, 'PAY-1');
    assert.ok(r.ok);
    assert.equal(r.value.status, 'unverifiable');
    assert.equal(r.value.assumptions[0]?.status, 'unverifiable');
    assert.equal(r.value.assumptions[0]?.pageId, undefined);
  });
});

describe('scheduled reconciliation', () => {
  test('re-checks every anchored page once, even when several issues share it', async () => {
    const env = await captured();
    await captureAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', expectedRev: 1, text: 'Second', pageId: '123', sectionKey: 'other' });
    env.pages.set('123', pageFetch('14', 4));
    const r = await reconcile(env.deps);
    assert.deepEqual(r.pages, 1);
    assert.deepEqual(r.committed, ['10001']);
    assert.equal((await env.store.get('10001'))?.assumptions[0]?.status, 'needs-revalidation');
  });

  test('a page that disappeared becomes unverifiable, never current', async () => {
    const env = await captured();
    env.pages.delete('123');
    await reconcile(env.deps);
    assert.equal((await env.store.get('10001'))?.assumptions[0]?.status, 'unverifiable');
  });

  test('a storage failure on one issue is retried later and does not stop the run', async () => {
    const env = await captured();
    await captureAssumption(env.deps, { issueId: '10002', accountId: 'acc-alice', expectedRev: 0, text: 'Other issue', pageId: '123', sectionKey: 'refunds' });
    env.pages.set('123', pageFetch('14', 4));
    const get = env.store.get.bind(env.store);
    env.store.get = async (id) => { if (id === '10001') throw new Error('RATE_LIMIT_EXCEEDED'); return get(id); };
    const r = await reconcile(env.deps);
    assert.deepEqual(r.retry, ['10001']);
    assert.deepEqual(r.committed, ['10002']);
  });

  test('a run with nothing anchored does nothing', async () => {
    const { deps } = setup();
    assert.deepEqual(await reconcile(deps), { pages: 0, committed: [], unchanged: [], retry: [], failed: [] });
  });
});

describe('source freshness', () => {
  const at = (h: number) => new Date(Date.parse('2026-12-04T10:00:00.000Z') + h * 3_600_000).toISOString();
  const view = async (deps: Deps) => {
    const r = await getStatus(deps, '10001');
    assert.ok(r.ok);
    return r.value;
  };

  test('a fresh capture counts as a check: current, with the check time', async () => {
    const env = await captured();
    const v = await view(env.deps);
    assert.equal(v.assumptions[0]?.status, 'current');
    assert.equal(v.assumptions[0]?.sourceCheckedAt, at(0));
    assert.equal(v.assumptions[0]?.unverifiableReason, undefined);
  });

  test('an unchanged page check records the check time without a new contract revision', async () => {
    const env = await captured();
    env.deps.now = () => at(2);
    const r = await observePage(env.deps, '123');
    assert.deepEqual(r.unchanged, ['10001']);
    assert.equal((await env.store.get('10001'))?.contract.rev, 1);
    assert.equal((await view(env.deps)).assumptions[0]?.sourceCheckedAt, at(2));
  });

  test('transient failure, then recovery: stays current while within the freshness window', async () => {
    const env = await captured();
    env.pages.set('123', { kind: 'transient', pageId: '123', httpStatus: 503 });
    env.deps.now = () => at(2);
    await observePage(env.deps, '123');
    assert.equal((await view(env.deps)).assumptions[0]?.status, 'current');
    env.pages.set('123', pageFetch('30', 3));
    env.deps.now = () => at(2.5);
    await observePage(env.deps, '123');
    const v = await view(env.deps);
    assert.equal(v.assumptions[0]?.status, 'current');
    assert.equal(v.assumptions[0]?.sourceCheckedAt, at(2.5));
  });

  test('persistent transient failures: current becomes unverifiable (check overdue) after 3 hours', async () => {
    const env = await captured();
    env.pages.set('123', { kind: 'transient', pageId: '123', httpStatus: 503 });
    for (const h of [1, 2, 3, 3.5]) { env.deps.now = () => at(h); await reconcile(env.deps); }
    const v = await view(env.deps);
    assert.equal(v.status, 'unverifiable');
    assert.equal(v.assumptions[0]?.status, 'unverifiable');
    assert.equal(v.assumptions[0]?.unverifiableReason, 'check-overdue');
    // Stored state is untouched: only the read model degrades.
    assert.equal((await env.store.get('10001'))?.assumptions[0]?.status, 'current');
    // Recovery: a successful check makes it current again.
    env.pages.set('123', pageFetch('30', 3));
    await reconcile(env.deps);
    assert.equal((await view(env.deps)).assumptions[0]?.status, 'current');
  });

  test('exactly 3 hours after a check is still fresh; a check time in the future counts as overdue', async () => {
    const env = await captured();
    env.deps.now = () => at(3);
    assert.equal((await view(env.deps)).assumptions[0]?.status, 'current');
    env.deps.now = () => at(-1);
    assert.equal((await view(env.deps)).assumptions[0]?.unverifiableReason, 'check-overdue');
  });

  test('a capture on another issue does not refresh a page whose check is failing for this one', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    const commit = env.store.commit.bind(env.store);
    env.store.commit = async (c) => { if (c.issueId === '10001') throw new Error('RATE_LIMIT_EXCEEDED'); return commit(c); };
    env.deps.now = () => at(3.5);
    const r = await captureAssumption(env.deps, { issueId: '10002', accountId: 'acc-alice', expectedRev: 0, text: 'Other issue', pageId: '123', sectionKey: 'refunds' });
    assert.ok(r.ok);
    assert.equal((await view(env.deps)).assumptions[0]?.unverifiableReason, 'check-overdue');
  });

  test('a changed page whose commit keeps failing is not marked checked, so it goes overdue', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    env.store.commit = async () => { throw new Error('RATE_LIMIT_EXCEEDED'); };
    env.deps.now = () => at(3.5);
    const r = await observePage(env.deps, '123');
    assert.deepEqual(r.retry, ['10001']);
    assert.equal((await view(env.deps)).assumptions[0]?.unverifiableReason, 'check-overdue');
  });

  test('an unavailable source is distinguished from a confirmed change and from an overdue check', async () => {
    const env = await captured();
    env.pages.delete('123');
    await observePage(env.deps, '123');
    const v = await view(env.deps);
    assert.equal(v.assumptions[0]?.status, 'unverifiable');
    assert.equal(v.assumptions[0]?.unverifiableReason, 'source-unavailable');
    assert.equal(v.assumptions[0]?.sourceCheckedAt, at(0), 'a 404 is not a successful read');
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const changed = await view(env.deps);
    assert.equal(changed.assumptions[0]?.status, 'needs-revalidation');
    assert.equal(changed.assumptions[0]?.unverifiableReason, undefined);
  });

  test('a viewer who cannot read the source gets no check time and only a no-access reason', async () => {
    const env = await captured({ readable: [] });
    const fresh = await view(env.deps);
    assert.equal(fresh.assumptions[0]?.sourceCheckedAt, undefined);
    assert.equal(fresh.assumptions[0]?.unverifiableReason, 'no-access');
    env.pages.delete('123');
    await observePage(env.deps, '123');
    const gone = await view(env.deps);
    assert.equal(gone.assumptions[0]?.status, 'unverifiable');
    assert.equal(gone.assumptions[0]?.unverifiableReason, 'no-access');
  });
});

describe('agent status (get-context-contract-status)', () => {
  const agent = async (deps: Deps, key = 'PAY-1') => {
    const r = await getContextContractStatus(deps, key);
    assert.ok(r.ok, JSON.stringify(r));
    return r.value;
  };

  test('no contract: overall none, no review required', async () => {
    const v = await agent(setup().deps);
    assert.deepEqual({ issueKey: v.issueKey, overall: v.overall, reviewRequired: v.reviewRequired, assumptions: v.assumptions }, { issueKey: 'PAY-1', overall: 'none', reviewRequired: false, assumptions: [] });
    assert.equal(v.disclaimer, DISCLAIMER);
  });

  test('current context: minimal fields, no revision, page ids, excerpts or diffs', async () => {
    const env = await captured();
    const v = await agent(env.deps);
    assert.equal(v.overall, 'current');
    assert.equal(v.reviewRequired, false);
    assert.deepEqual(v.assumptions, [{ id: 'a-1', text: 'Refund window is 30 days', state: 'current', label: 'Current', group: 'current', source: { pinnedVersion: 3, latestObservedVersion: 3 }, sourceCheckedAt: '2026-12-04T10:00:00.000Z' }]);
    const json = JSON.stringify(v);
    // M9.7 adds page versions for a user who can read the page. Page id, section, excerpt, revision and diff stay out.
    for (const leak of ['"rev"', '123', 'Window is', 'refunds', 'pageId', 'excerpt', 'sectionKey']) assert.ok(!json.includes(leak), leak);
  });

  test('a confirmed source change is suspect, with the change reason and a review instruction', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const v = await agent(env.deps);
    assert.equal(v.overall, 'suspect');
    assert.equal(v.reviewRequired, true);
    assert.equal(v.assumptions[0]?.state, 'suspect');
    assert.equal(v.assumptions[0]?.reason, 'section-changed');
    assert.match(v.assumptions[0]?.review ?? '', /review/i);
    assert.ok(!JSON.stringify(v).includes('14 days'), 'no diff text');
  });

  test('a deleted source is suspect; an unreadable source is unverifiable; both need review', async () => {
    const env = await captured();
    env.pages.set('123', pageFetch('30', 4, 'trashed'));
    await observePage(env.deps, '123');
    assert.deepEqual([(await agent(env.deps)).assumptions[0]?.state, (await agent(env.deps)).assumptions[0]?.reason], ['suspect', 'source-deleted']);
    const gone = await captured();
    gone.pages.delete('123');
    await observePage(gone.deps, '123');
    const v = await agent(gone.deps);
    assert.deepEqual([v.overall, v.reviewRequired, v.assumptions[0]?.state, v.assumptions[0]?.reason], ['unverifiable', true, 'unverifiable', 'source-unavailable']);
  });

  test('an overdue check is unverifiable with reason check-overdue', async () => {
    const env = await captured();
    env.deps.now = () => '2026-12-04T13:30:00.000Z';
    const v = await agent(env.deps);
    assert.deepEqual([v.overall, v.assumptions[0]?.state, v.assumptions[0]?.reason], ['unverifiable', 'unverifiable', 'check-overdue']);
  });

  test('a follow-up key the caller cannot browse is never returned, in the Rovo action or the issue panel', async () => {
    const env = await captured();
    await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'invalidated', reason: 'Policy changed', followUpIssueKey: 'SEC-9', expectedRev: 1 });
    const v = await agent(env.deps);
    assert.equal(v.assumptions[0]?.state, 'invalidated', 'the invalidation itself is still shown');
    assert.ok(!JSON.stringify(v).includes('SEC-9'), 'Rovo must not return a key Jira hides from the caller');
    const panel = await getStatus(env.deps, 'PAY-1');
    assert.ok(panel.ok && !JSON.stringify(panel.value).includes('SEC-9'), 'the issue panel must not return it either');
  });

  test('a follow-up key whose visibility check fails transiently is withheld, not guessed', async () => {
    const env = await captured();
    await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'invalidated', reason: 'Policy changed', followUpIssueKey: 'PAY-2', expectedRev: 1 });
    const inner = env.deps.jira.getIssue;
    const flaky = { ...env.deps, jira: { getIssue: async (k: string, as: 'user') => (k === 'PAY-2' ? { kind: 'transient' as const, httpStatus: 503 } : inner(k, as)) } };
    const v = await agent(flaky);
    assert.equal(v.assumptions[0]?.followUpIssueKey, undefined);
  });

  test('invalidated context is reported with its follow-up and needs no review', async () => {
    const env = await captured();
    await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'invalidated', reason: 'Policy changed', followUpIssueKey: 'PAY-2', expectedRev: 1 });
    const v = await agent(env.deps);
    assert.deepEqual([v.overall, v.reviewRequired, v.assumptions[0]?.state, v.assumptions[0]?.followUpIssueKey], ['invalidated', false, 'invalidated', 'PAY-2']);
    assert.ok(!JSON.stringify(v).includes('Policy changed'), 'review reasons are not returned');
  });

  test('a user who cannot read the source sees no reason detail, no check time, only no-access', async () => {
    const env = await captured({ readable: [] });
    env.pages.set('123', pageFetch('14', 4));
    await observePage(env.deps, '123');
    const v = await agent(env.deps);
    assert.deepEqual(v.assumptions[0], { id: 'a-1', text: 'Refund window is 30 days', state: 'unverifiable', label: 'Unverifiable', group: 'attention', reason: 'no-access',
      review: 'The requesting user cannot read the source page. Ask someone with access to review it in the ContextLock panel.' });
  });

  test('a page the user cannot read is never reported current, so a later change cannot be inferred', async () => {
    const env = await captured({ readable: [] });
    const v = await agent(env.deps);
    assert.deepEqual([v.overall, v.reviewRequired, v.assumptions[0]?.state, v.assumptions[0]?.reason, v.assumptions[0]?.sourceCheckedAt], ['unverifiable', true, 'unverifiable', 'no-access', undefined]);
  });

  test('hidden control and bidi characters are stripped from assumption text sent to agents', async () => {
    const env = setup();
    await captureAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', expectedRev: 0, text: 'Refund\u202E window\u200B is 30 days', pageId: '123', sectionKey: 'refunds' });
    assert.equal((await agent(env.deps)).assumptions[0]?.text, 'Refund window is 30 days');
  });

  test('overall takes the worst state: unverifiable outranks invalidated', async () => {
    const env = await captured();
    await captureAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', expectedRev: 1, text: 'Second', pageId: '123', sectionKey: 'other' });
    await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'invalidated', reason: 'x', expectedRev: 2 });
    env.deps.now = () => '2026-12-04T13:30:00.000Z';
    const v = await agent(env.deps);
    assert.deepEqual([v.overall, v.reviewRequired], ['unverifiable', true]);
  });

  test('an issue the user cannot view is forbidden, the same as a missing one', async () => {
    assert.deepEqual(await getContextContractStatus((await captured({ canView: false })).deps, 'PAY-1'), { ok: false, error: 'forbidden' });
    assert.deepEqual(await getContextContractStatus(setup().deps, 'NOPE-9'), { ok: false, error: 'forbidden' });
  });
});

describe('panel view: page titles', () => {
  test('a readable source gets its title, fetched as the user for readable pages only', async () => {
    const env = await captured();
    env.titleCalls.length = 0;
    const r = await getPanelView(env.deps, '10001');
    assert.ok(r.ok);
    assert.equal(r.value.assumptions[0]?.pageTitle, 'Refund policy');
    assert.deepEqual(env.titleCalls, [{ ids: ['123'], as: 'user' }]);
  });

  test('a redacted source never gets a title, and no title lookup is made', async () => {
    const env = await captured({ readable: [] });
    env.titleCalls.length = 0;
    const r = await getPanelView(env.deps, '10001');
    assert.ok(r.ok);
    assert.equal(r.value.assumptions[0]?.redacted, true);
    assert.equal(r.value.assumptions[0]?.pageTitle, undefined);
    assert.deepEqual(env.titleCalls, []);
  });

  test('a failed or empty title lookup leaves the title out and never fails the panel', async () => {
    const empty = await captured({ titles: new Map() });
    const r = await getPanelView(empty.deps, '10001');
    assert.ok(r.ok);
    assert.equal(r.value.assumptions[0]?.pageTitle, undefined);
    const throwing = await captured();
    throwing.deps.confluence.getPageTitles = async () => { throw new Error('boom'); };
    const t = await getPanelView(throwing.deps, '10001');
    assert.ok(t.ok);
    assert.equal(t.value.assumptions[0]?.pageTitle, undefined);
  });

  test('getStatus, which the Rovo action uses, carries no title and makes no title lookup', async () => {
    const env = await captured();
    env.titleCalls.length = 0;
    const r = await getStatus(env.deps, '10001');
    assert.ok(r.ok);
    assert.equal(r.value.assumptions[0]?.pageTitle, undefined);
    assert.deepEqual(env.titleCalls, []);
  });

  test('a hidden issue is refused before any title lookup', async () => {
    const env = await captured();
    env.titleCalls.length = 0;
    const hidden = { ...env.deps, jira: { getIssue: async () => ({ kind: 'unavailable' as const, httpStatus: 404 }) } };
    assert.deepEqual(await getPanelView(hidden, '10001'), { ok: false, error: 'forbidden' });
    assert.deepEqual(env.titleCalls, []);
  });
});
