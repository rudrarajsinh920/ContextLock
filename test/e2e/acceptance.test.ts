// Release acceptance scenario (Milestone 6), run through the Forge handler factories: issue panel
// resolvers, the Confluence page-event trigger, the scheduled reconcile and the Rovo action. Only the
// platform is faked (in-memory store, fake Jira, Confluence and permission checks, as in the other suites).
// Mocked: this proves ContextLock's own flow, NOT live Forge, Jira, Confluence or Rovo behavior. The
// same scenario must be repeated on a development site: docs/ContextLock-Live-Checklist.md.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Deps } from '../../src/contract/service.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { contextStatusAction } from '../../src/forge/actions.ts';
import { resolverHandlers } from '../../src/forge/resolvers.ts';
import { onPageEvent, onSchedule } from '../../src/forge/triggers.ts';
import type { PageFetch } from '../../src/integration/ports.ts';

const T0 = Date.parse('2026-12-07T09:00:00.000Z');
const page = (days: string, version: number): PageFetch => ({
  kind: 'page', pageId: '123', version, status: 'current', title: 'Refund policy',
  body: `<h1>Refunds</h1><p>Customers can request a refund within ${days} days.</p><h1>Shipping</h1><p>Ships in 2 days.</p>`,
});

interface Person { accountId: string; canEdit: boolean; canView: boolean; readsPage: boolean }
const DEV: Person = { accountId: 'acc-dev', canEdit: true, canView: true, readsPage: true };
const LEAD: Person = { accountId: 'acc-lead', canEdit: true, canView: true, readsPage: true };
const VIEWER: Person = { accountId: 'acc-viewer', canEdit: false, canView: true, readsPage: true };
const NO_PAGE: Person = { accountId: 'acc-contractor', canEdit: true, canView: true, readsPage: false };
const OUTSIDER: Person = { accountId: 'acc-outsider', canEdit: false, canView: false, readsPage: false };

/** One site: shared storage and Confluence, with per-person Jira and Confluence permissions. */
function site() {
  const store = new MemoryContractStore();
  const pages = new Map<string, PageFetch>([['123', page('30', 7)]]);
  let clock = T0;
  let ids = 0;
  const deps = (p: Person | null): Deps => ({
    store,
    confluence: { async getPage(pageId, as) {
      if (as === 'user' && !p?.readsPage) return { kind: 'unavailable', pageId, httpStatus: 403 };
      return pages.get(pageId) ?? { kind: 'unavailable', pageId, httpStatus: 404 };
    }, async getPageTitles(ids, as) {
      assert.equal(as, 'user', 'titles are always read as the user');
      return new Map(p?.readsPage ? ids.map((id) => [id, 'Refund policy']) : []);
    } },
    permissions: {
      async canEditIssue() { return p?.canEdit ?? false; },
      async readablePages(ids) { return new Set(p?.readsPage ? ids : []); },
    },
    jira: { async getIssue(k, as) {
      assert.equal(as, 'user', 'issue reads are always as the user');
      return p !== null && p.canView && ['10001', 'PAY-42'].includes(k) ? { kind: 'issue', id: '10001', key: 'PAY-42' } : { kind: 'unavailable', httpStatus: 404 };
    } },
    now: () => new Date(clock).toISOString(),
    newId: () => `a-${++ids}`,
  });
  const ctx = (p: Person) => ({ accountId: p.accountId, extension: { issue: { id: '10001', key: 'PAY-42' } } });
  const as = (p: Person) => {
    const h = resolverHandlers(() => deps(p));
    return {
      panel: () => h.getPanel({ payload: {}, context: ctx(p) }),
      history: () => h.getHistory({ payload: {}, context: ctx(p) }),
      sections: (pageRef: string) => h.listSections({ payload: { pageRef }, context: ctx(p) }),
      pin: (payload: Record<string, unknown>) => h.addAssumption({ payload, context: ctx(p) }),
      decide: (payload: Record<string, unknown>) => h.revalidate({ payload, context: ctx(p) }),
      agent: (payload: unknown) => contextStatusAction(() => deps(p))(payload, { principal: { accountId: p.accountId } }),
    };
  };
  const pageEdited = (days: string, version: number) => {
    pages.set('123', page(days, version));
    return onPageEvent(() => deps(null))({ eventType: 'avi:confluence:updated:page', selfGenerated: false, content: { id: '123', type: 'page', version: { number: version } } });
  };
  return { store, pages, as, pageEdited, reconcile: () => onSchedule(() => deps(null)), advanceHours: (h: number) => { clock += h * 3_600_000; } };
}

/** Steps 1-3: open the issue, pin a section, see "current". */
async function pinned() {
  const s = site();
  const dev = s.as(DEV);
  const empty = await dev.panel();
  assert.ok(empty.ok && empty.value.status === 'empty' && empty.value.rev === 0);
  const list = await dev.sections('https://example.atlassian.net/wiki/spaces/PAY/pages/123/Refund+policy');
  assert.ok(list.ok);
  const refunds = list.value.sections.find((x) => x.key === 'refunds');
  assert.ok(refunds);
  const r = await dev.pin({ expectedRev: 0, text: 'Refunds are allowed for 30 days', pageId: list.value.pageId, sectionKey: refunds.key, occurrence: refunds.occurrence });
  assert.deepEqual(r, { ok: true, value: { rev: 1 } });
  return s;
}

describe('acceptance: pin, detect, review, revalidate, audit, agent', () => {
  test('the full happy path', async () => {
    const s = await pinned();
    const dev = s.as(DEV);
    const lead = s.as(LEAD);

    // 3. Current, with a check time.
    const current = await dev.panel();
    assert.ok(current.ok);
    assert.equal(current.value.status, 'current');
    assert.ok(current.value.assumptions[0]?.sourceCheckedAt);

    // 4-5. The Refunds section changes; the page event flags it.
    s.advanceHours(1);
    assert.equal(await s.pageEdited('14', 8), undefined);
    const flagged = await dev.panel();
    assert.ok(flagged.ok);
    const a = flagged.value.assumptions[0]!;
    assert.equal(flagged.value.status, 'needs-revalidation');
    assert.equal(a.pending?.reason, 'section-changed');

    // 6. The developer sees the difference.
    const ops = a.pending?.diff?.ops ?? [];
    assert.ok(ops.some((o) => o.op === 'delete' && o.text.includes('30')) && ops.some((o) => o.op === 'insert' && o.text.includes('14')), JSON.stringify(ops));

    // 7. An authorized lead confirms it still holds.
    const ok = await lead.decide({ expectedRev: flagged.value.rev, assumptionId: a.id, decision: 'still-valid', evidenceId: a.pending?.evidenceId, reason: 'Checked with finance: 14 days is the new policy and the code already handles it.' });
    assert.ok(ok.ok, JSON.stringify(ok));
    const after = await dev.panel();
    assert.ok(after.ok && after.value.status === 'current');

    // 8. The audit trail records each step, newest first, with the lead as actor.
    const history = await dev.history();
    assert.ok(history.ok);
    assert.deepEqual(history.value.events.map((e) => e.action), ['revalidated', 'change-detected', 'assumption-added']);
    assert.deepEqual(history.value.events[0]?.actor, { kind: 'user', accountId: 'acc-lead' });

    // 9. An authorized agent sees the updated status.
    const agent = await dev.agent({ context: { jira: { issueKey: 'PAY-42' } } });
    assert.ok(agent.ok, JSON.stringify(agent));
    assert.deepEqual([agent.value.overall, agent.value.reviewRequired, agent.value.assumptions[0]?.state], ['current', false, 'current']);
  });

  test('the agent reports a pending change as suspect before anyone reviews it', async () => {
    const s = await pinned();
    await s.pageEdited('14', 8);
    const r = await s.as(DEV).agent({ issueKey: 'PAY-42' });
    assert.ok(r.ok);
    assert.deepEqual([r.value.overall, r.value.reviewRequired, r.value.assumptions[0]?.reason], ['suspect', true, 'section-changed']);
  });

  test('an edit to another section is checked and ignored', async () => {
    const s = await pinned();
    const edited = page('30', 8) as Extract<PageFetch, { kind: 'page' }>;
    const body = edited.body.replace('Ships in 2 days', 'Ships in 5 days');
    assert.notEqual(body, edited.body);
    s.pages.set('123', { ...edited, body });
    s.advanceHours(1);
    await s.reconcile();
    const r = await s.as(DEV).panel();
    assert.ok(r.ok);
    assert.deepEqual([r.value.status, r.value.rev], ['current', 2]);
    assert.equal(r.value.assumptions[0]?.sourceCheckedAt, new Date(T0 + 3_600_000).toISOString());
    const h = await s.as(DEV).history();
    assert.ok(h.ok && h.value.events[0]?.action === 'change-ignored');
  });
});

describe('acceptance: negative cases', () => {
  test('trashed source: reported as source deleted, and suspect to agents', async () => {
    const s = await pinned();
    s.pages.set('123', { ...page('30', 8), status: 'trashed' } as PageFetch);
    await s.reconcile();
    const r = await s.as(DEV).panel();
    assert.ok(r.ok && r.value.status === 'source-deleted');
    const agent = await s.as(DEV).agent({ issueKey: 'PAY-42' });
    assert.ok(agent.ok);
    assert.deepEqual([agent.value.overall, agent.value.assumptions[0]?.reason], ['suspect', 'source-deleted']);
  });

  test('inaccessible source: a page the app gets 403/404 for becomes unverifiable, never current', async () => {
    const s = await pinned();
    s.pages.delete('123');
    await s.reconcile();
    const r = await s.as(DEV).panel();
    assert.ok(r.ok);
    assert.deepEqual([r.value.status, r.value.assumptions[0]?.unverifiableReason], ['unverifiable', 'source-unavailable']);
    const agent = await s.as(DEV).agent({ issueKey: 'PAY-42' });
    assert.ok(agent.ok && agent.value.reviewRequired);
  });

  test('stale context: no successful check for over 3 hours is check-overdue; a good check restores it', async () => {
    const s = await pinned();
    s.pages.set('123', { kind: 'transient', pageId: '123', httpStatus: 503 });
    for (let h = 0; h < 3; h++) { s.advanceHours(1); await s.reconcile(); }
    const edge = await s.as(DEV).panel();
    assert.ok(edge.ok && edge.value.status === 'current', 'exactly 3 hours is still fresh');
    s.advanceHours(1);
    await s.reconcile();
    const stale = await s.as(DEV).agent({ issueKey: 'PAY-42' });
    assert.ok(stale.ok);
    assert.deepEqual([stale.value.overall, stale.value.assumptions[0]?.reason], ['unverifiable', 'check-overdue']);
    s.pages.set('123', page('30', 7));
    await s.reconcile();
    const back = await s.as(DEV).panel();
    assert.ok(back.ok && back.value.status === 'current');
  });

  test('concurrent updates: of two saves on the same revision, one commits and the other is rejected as stale', async () => {
    const s = await pinned();
    await s.pageEdited('14', 8);
    const p = await s.as(DEV).panel();
    assert.ok(p.ok);
    const id = p.value.assumptions[0]!.id;
    const [x, y] = await Promise.all([
      s.as(DEV).decide({ expectedRev: p.value.rev, assumptionId: id, decision: 'still-valid', evidenceId: p.value.assumptions[0]!.pending?.evidenceId, reason: 'fine' }),
      s.as(LEAD).decide({ expectedRev: p.value.rev, assumptionId: id, decision: 'invalidated', reason: 'policy changed' }),
    ]);
    assert.deepEqual([x, y].filter((r) => !r.ok), [{ ok: false, error: 'stale-revision' }]);
    const h = await s.as(DEV).history();
    assert.ok(h.ok && h.value.events.filter((e) => e.action === 'revalidated' || e.action === 'invalidated').length === 1);
    assert.equal((await s.store.get('10001'))?.contract.rev, p.value.rev + 1);
  });

  test('unauthorized users: viewers cannot write, page-blind users cannot confirm, outsiders see nothing', async () => {
    const s = await pinned();
    await s.pageEdited('14', 8);
    const p = await s.as(DEV).panel();
    assert.ok(p.ok);
    const decision = { expectedRev: p.value.rev, assumptionId: p.value.assumptions[0]!.id, decision: 'still-valid', reason: 'looks fine' };

    assert.deepEqual(await s.as(VIEWER).decide(decision), { ok: false, error: 'forbidden' });
    assert.deepEqual(await s.as(VIEWER).pin({ expectedRev: p.value.rev, text: 'x', pageId: '123' }), { ok: false, error: 'forbidden' });
    assert.deepEqual(await s.as(NO_PAGE).decide(decision), { ok: false, error: 'forbidden-source' });

    // A user who cannot read the page sees no evidence and no change signal.
    const blind = await s.as(NO_PAGE).panel();
    assert.ok(blind.ok);
    const b = blind.value.assumptions[0]!;
    assert.deepEqual([b.status, b.unverifiableReason, b.redacted, b.pending, b.excerpt, b.pageId], ['unverifiable', 'no-access', true, undefined, undefined, undefined]);

    // Someone who cannot view the issue: panel, history and agent all refuse, the same as a missing issue.
    assert.deepEqual(await s.as(OUTSIDER).panel(), { ok: false, error: 'forbidden' });
    assert.deepEqual(await s.as(OUTSIDER).history(), { ok: false, error: 'forbidden' });
    assert.deepEqual(await s.as(OUTSIDER).agent({ issueKey: 'PAY-42' }), { ok: false, error: 'forbidden' });
    assert.deepEqual(await s.as(DEV).agent({ issueKey: 'NOPE-1' }), { ok: false, error: 'forbidden' });

    // Nothing was written by the refused calls.
    assert.equal((await s.store.get('10001'))?.contract.rev, p.value.rev);
  });
});
