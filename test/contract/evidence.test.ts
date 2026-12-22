// M10.1 decision integrity: a human "still valid" is bound to the evidence the reviewer was shown.
// Mocked tests (in-memory store, fake Confluence). They check ContextLock's own logic, not live Forge behavior.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addAssumption, emptySnapshot, evidenceIdOf, revalidate } from '../../src/contract/lifecycle.ts';
import type { Assumption, Change } from '../../src/contract/model.ts';
import {
  captureAssumption, getAuditView, getStatus, observePage, resolveAssumption, revalidateAssumption, type Deps,
} from '../../src/contract/service.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import { getContextContractStatus } from '../../src/contract/agent.ts';
import { resolverHandlers } from '../../src/forge/resolvers.ts';
import type { PageFetch } from '../../src/integration/ports.ts';
import { capture } from '../../src/anchoring/anchor.ts';

const body = (refunds: string, other = 'o') => `<h1>Refunds</h1><p>Window is ${refunds} days.</p><h1>Other</h1><p>${other}</p>`;
const pageFetch = (refunds: string, version: number, other = 'o'): PageFetch =>
  ({ kind: 'page', pageId: '123', version, status: 'current', title: 'Refund policy', body: body(refunds, other) });

function setup(options: { canEdit?: boolean; readable?: string[] } = {}) {
  const pages = new Map<string, PageFetch>([['123', pageFetch('30', 3)]]);
  let ids = 0;
  const store = new MemoryContractStore({ pageSize: 2 });
  const deps: Deps = {
    store,
    confluence: {
      async getPage(pageId) { return pages.get(pageId) ?? { kind: 'unavailable', pageId, httpStatus: 404 }; },
      async getPageTitles() { return new Map([['123', 'Refund policy']]); },
    },
    permissions: {
      async canEditIssue() { return options.canEdit ?? true; },
      async readablePages(pageIds) { return new Set(pageIds.filter((p) => (options.readable ?? ['123']).includes(p))); },
    },
    jira: {
      async getIssue(keyOrId) {
        return ['10001', 'PAY-1'].includes(keyOrId) ? { kind: 'issue', id: '10001', key: 'PAY-1' } : { kind: 'unavailable', httpStatus: 404 };
      },
    },
    now: () => '2026-12-04T10:00:00.000Z',
    newId: () => `a-${++ids}`,
  };
  return { deps, store, pages };
}

/** One pinned assumption whose source then changed: rev 2, needs-revalidation, observed version 4. */
async function flagged() {
  const env = setup();
  const r = await captureAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', expectedRev: 0, text: 'Refund window is 30 days', pageId: '123', sectionKey: 'refunds' });
  assert.ok(r.ok, JSON.stringify(r));
  env.pages.set('123', pageFetch('14', 4));
  await observePage(env.deps, '123');
  return env;
}

/** What the panel shows a reader right now: the revision and the evidence id of the first pending assumption. */
async function shown(deps: Deps, id = 'a-1') {
  const v = await getStatus(deps, 'PAY-1');
  assert.ok(v.ok);
  const a = v.value.assumptions.find((x) => x.id === id);
  return { rev: v.value.rev, evidenceId: a?.pending?.evidenceId, view: a };
}

const decide = (deps: Deps, p: { expectedRev: number; evidenceId?: string; assumptionId?: string; decision?: 'still-valid' | 'invalidated'; accountId?: string }) =>
  revalidateAssumption(deps, {
    issueId: '10001', accountId: p.accountId ?? 'acc-alice', assumptionId: p.assumptionId ?? 'a-1', decision: p.decision ?? 'still-valid', reason: 'checked',
    expectedRev: p.expectedRev, ...(p.evidenceId !== undefined ? { evidenceId: p.evidenceId } : {}),
  });

/** Everything a rejected decision must leave untouched. */
async function fingerprint(env: { store: MemoryContractStore }) {
  const snap = await env.store.get('10001');
  return JSON.stringify({ snap, audit: await env.store.audit('10001') });
}

describe('evidence-bound confirmation (service)', () => {
  test('current revision and matching evidence: confirmed, pinned to the version the reviewer saw', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    assert.match(seen.evidenceId ?? '', /^[0-9a-f]{64}$/);
    const r = await decide(env.deps, { expectedRev: seen.rev, evidenceId: seen.evidenceId });
    assert.ok(r.ok, JSON.stringify(r));
    const a = (await env.store.get('10001'))!.assumptions[0]!;
    assert.equal(a.status, 'current');
    assert.equal(a.source.pageVersion, 4);
    assert.deepEqual((await env.store.audit('10001')).map((e) => e.action), ['assumption-added', 'change-detected', 'revalidated']);
  });

  test('stale contract revision is rejected and changes nothing', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    const before = await fingerprint(env);
    const r = await decide(env.deps, { expectedRev: seen.rev - 1, evidenceId: seen.evidenceId });
    assert.deepEqual(r, { ok: false, error: 'stale-revision' });
    assert.equal(await fingerprint(env), before);
  });

  test('S-1: current revision but the source moved on after the dialog opened is rejected, nothing pinned', async () => {
    const env = await flagged();
    const opened = await shown(env.deps); // the reviewer reads the 30 -> 14 diff at version 4
    env.pages.set('123', pageFetch('7', 5)); // the page changes again while the dialog is open
    await observePage(env.deps, '123');
    const fresh = await shown(env.deps);
    assert.ok(fresh.rev > opened.rev);
    assert.notEqual(fresh.evidenceId, opened.evidenceId);

    const before = await fingerprint(env);
    // The old bug: stale evidence combined with the refreshed revision.
    const r = await decide(env.deps, { expectedRev: fresh.rev, evidenceId: opened.evidenceId });
    assert.deepEqual(r, { ok: false, error: 'stale-evidence' });
    assert.equal(await fingerprint(env), before);
    const a = (await env.store.get('10001'))!.assumptions[0]!;
    assert.equal(a.status, 'needs-revalidation');
    assert.equal(a.source.pageVersion, 3, 'the unseen version 5 must not be pinned');
  });

  test('source changing while a review is open: the old revision is rejected too', async () => {
    const env = await flagged();
    const opened = await shown(env.deps);
    env.pages.set('123', pageFetch('7', 5));
    await observePage(env.deps, '123');
    const before = await fingerprint(env);
    assert.deepEqual(await decide(env.deps, { expectedRev: opened.rev, evidenceId: opened.evidenceId }), { ok: false, error: 'stale-revision' });
    assert.equal(await fingerprint(env), before);
  });

  test('after the rejection, a decision on freshly reviewed evidence is accepted and pins the new version', async () => {
    const env = await flagged();
    const opened = await shown(env.deps);
    env.pages.set('123', pageFetch('7', 5));
    await observePage(env.deps, '123');
    const fresh = await shown(env.deps);
    assert.equal((await decide(env.deps, { expectedRev: fresh.rev, evidenceId: opened.evidenceId })).ok, false);
    const r = await decide(env.deps, { expectedRev: fresh.rev, evidenceId: fresh.evidenceId });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await env.store.get('10001'))!.assumptions[0]!.source.pageVersion, 5);
  });

  test('mismatched evidence identity is rejected: forged, malformed and another assumption\'s id', async () => {
    const env = setup();
    for (const [text, key] of [['Refund window', 'refunds'], ['Other note', 'other']] as const) {
      const snap = await env.store.get('10001');
      const r = await captureAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', expectedRev: snap?.contract.rev ?? 0, text, pageId: '123', sectionKey: key });
      assert.ok(r.ok, JSON.stringify(r));
    }
    env.pages.set('123', pageFetch('14', 4, 'changed'));
    await observePage(env.deps, '123');
    const one = await shown(env.deps, 'a-1');
    const two = await shown(env.deps, 'a-2');
    assert.ok(one.evidenceId && two.evidenceId && one.evidenceId !== two.evidenceId);
    const before = await fingerprint(env);
    for (const evidenceId of ['f'.repeat(64), 'not-a-digest', two.evidenceId]) {
      assert.deepEqual(await decide(env.deps, { expectedRev: one.rev, evidenceId }), { ok: false, error: 'stale-evidence' }, evidenceId);
    }
    assert.equal(await fingerprint(env), before);
  });

  test('missing evidence identifiers are rejected, empty string included', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    const before = await fingerprint(env);
    assert.deepEqual(await decide(env.deps, { expectedRev: seen.rev }), { ok: false, error: 'evidence-required' });
    assert.deepEqual(await decide(env.deps, { expectedRev: seen.rev, evidenceId: '' }), { ok: false, error: 'evidence-required' });
    assert.equal(await fingerprint(env), before);
  });

  test('repeated submissions: rejected ones stay rejected, a confirmed one cannot be replayed, one audit event total', async () => {
    const env = await flagged();
    const opened = await shown(env.deps);
    env.pages.set('123', pageFetch('7', 5));
    await observePage(env.deps, '123');
    const fresh = await shown(env.deps);
    const before = await fingerprint(env);
    for (let i = 0; i < 3; i++) assert.deepEqual(await decide(env.deps, { expectedRev: fresh.rev, evidenceId: opened.evidenceId }), { ok: false, error: 'stale-evidence' });
    assert.equal(await fingerprint(env), before);

    const auditBefore = (await env.store.audit('10001')).length;
    const [a, b] = await Promise.all([
      decide(env.deps, { expectedRev: fresh.rev, evidenceId: fresh.evidenceId }),
      decide(env.deps, { expectedRev: fresh.rev, evidenceId: fresh.evidenceId }),
    ]);
    assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
    assert.equal((await env.store.audit('10001')).length, auditBefore + 1);
    assert.deepEqual(await decide(env.deps, { expectedRev: fresh.rev, evidenceId: fresh.evidenceId }), { ok: false, error: 'stale-revision' });
    assert.equal((await env.store.audit('10001')).length, auditBefore + 1);
  });

  test('invalidating needs no evidence and is not blocked by a stale or absent evidence id', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    const r = await decide(env.deps, { expectedRev: seen.rev, decision: 'invalidated' });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await env.store.get('10001'))!.assumptions[0]!.status, 'invalidated');
  });
});

describe('evidence binding keeps authorization and redaction', () => {
  test('a user who cannot read the source gets forbidden-source before any evidence comparison', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    const before = await fingerprint(env);
    const blind = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async () => new Set<string>() } };
    // Wrong, right and missing evidence all give the same answer: nothing about the page can be probed.
    for (const evidenceId of ['f'.repeat(64), seen.evidenceId, undefined]) {
      assert.deepEqual(await decide(blind, { expectedRev: seen.rev, ...(evidenceId !== undefined ? { evidenceId } : {}) }), { ok: false, error: 'forbidden-source' });
    }
    assert.equal(await fingerprint(env), before);
  });

  test('a user who cannot edit the issue is refused even with correct evidence', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    const before = await fingerprint(env);
    const denied = { ...env.deps, permissions: { ...env.deps.permissions, canEditIssue: async () => false } };
    assert.deepEqual(await decide(denied, { expectedRev: seen.rev, evidenceId: seen.evidenceId }), { ok: false, error: 'forbidden' });
    assert.equal(await fingerprint(env), before);
  });

  test('the evidence id is withheld from a viewer who cannot read the source, and never reaches Rovo or History', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    assert.ok(seen.evidenceId);
    const blind = { ...env.deps, permissions: { ...env.deps.permissions, readablePages: async () => new Set<string>() } };
    const v = await getStatus(blind, 'PAY-1');
    assert.ok(v.ok);
    assert.ok(!JSON.stringify(v.value).includes(seen.evidenceId), 'redacted view');
    const agent = await getContextContractStatus(env.deps, 'PAY-1');
    assert.ok(agent.ok);
    assert.ok(!JSON.stringify(agent.value).includes(seen.evidenceId), 'rovo output');
    const history = await getAuditView(env.deps, 'PAY-1');
    assert.ok(history.ok);
    assert.ok(!JSON.stringify(history.value).includes(seen.evidenceId), 'history');
  });

  test('the resolver requires a well-typed evidence id and passes it through to the service', async () => {
    const env = await flagged();
    const seen = await shown(env.deps);
    const h = resolverHandlers(() => env.deps);
    const context = { accountId: 'acc-alice', extension: { issue: { id: '10001' } } };
    const base = { expectedRev: seen.rev, assumptionId: 'a-1', decision: 'still-valid', reason: 'checked' };
    for (const evidenceId of [123, {}, 'x'.repeat(129)]) {
      assert.deepEqual(await h.revalidate({ payload: { ...base, evidenceId }, context }), { ok: false, error: 'bad-request' });
    }
    assert.deepEqual(await h.revalidate({ payload: base, context }), { ok: false, error: 'evidence-required' });
    assert.deepEqual(await h.revalidate({ payload: { ...base, evidenceId: 'f'.repeat(64) }, context }), { ok: false, error: 'stale-evidence' });
    const ok = await h.revalidate({ payload: { ...base, evidenceId: seen.evidenceId }, context });
    assert.ok(ok.ok, JSON.stringify(ok));
  });
});

describe('evidence id derivation', () => {
  const NOW = '2026-12-04T10:00:00.000Z';
  function pending(): Assumption {
    const added = addAssumption(emptySnapshot('10001', NOW), {
      id: 'a-1', text: 't', actor: { kind: 'user', accountId: 'acc-alice' }, expectedRev: 0,
      source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor: capture(body('30'), 'refunds') },
    }, NOW);
    assert.ok(added.ok);
    const a = added.value.assumptions[0]!;
    const c = capture(body('14'), 'refunds');
    return {
      ...a, status: 'needs-revalidation',
      pending: {
        reason: 'section-changed', observedVersion: 4, diff: { ops: [] } as never,
        candidate: { key: 'refunds', occurrence: 1, hash: c.hash, strictHash: c.strictHash!, excerpt: c.excerpt, suggestion: false },
      },
    };
  }

  test('is stable, and changes with the page, versions, either side of the diff or the candidate', () => {
    const a = pending();
    const id = evidenceIdOf(a);
    assert.match(id ?? '', /^[0-9a-f]{64}$/);
    assert.equal(evidenceIdOf(structuredClone(a)), id);
    const variants: Assumption[] = [
      { ...a, id: 'a-2' },
      { ...a, source: { ...a.source, pageId: '124' } },
      { ...a, source: { ...a.source, pageVersion: 9 } },
      { ...a, source: { ...a.source, anchor: { ...a.source.anchor, hash: 'x'.repeat(64) } } },
      { ...a, source: { ...a.source, anchor: { ...a.source.anchor, excerpt: 'other excerpt' } } },
      { ...a, pending: { ...a.pending!, observedVersion: 5 } },
      { ...a, pending: { ...a.pending!, reason: 'section-relocated' } },
      { ...a, pending: { ...a.pending!, candidate: { ...a.pending!.candidate!, hash: 'y'.repeat(64) } } },
      { ...a, pending: { ...a.pending!, candidate: { ...a.pending!.candidate!, key: 'other' } } },
      { ...a, pending: { ...a.pending!, candidate: { ...a.pending!.candidate!, suggestion: true } } },
    ];
    for (const v of variants) assert.notEqual(evidenceIdOf(v), id);
  });

  test('there is no evidence to bind unless a change is pending with a candidate', () => {
    const a = pending();
    assert.equal(evidenceIdOf({ ...a, status: 'current' }), undefined);
    const { pending: _p, ...none } = a;
    assert.equal(evidenceIdOf(none), undefined);
    assert.equal(evidenceIdOf({ ...a, pending: { ...a.pending!, candidate: undefined } as never }), undefined);
  });

  test('lifecycle: the check runs after the reason and the pending-change checks, never builds a change on mismatch', () => {
    const a = pending();
    const snap = { contract: { issueId: '10001', rev: 2, updatedAt: NOW }, assumptions: [a] };
    const input = { assumptionId: 'a-1', decision: 'still-valid' as const, actor: { kind: 'user', accountId: 'acc-alice' } as const, expectedRev: 2 };
    assert.deepEqual(revalidate(snap, { ...input, reason: ' ' }, NOW), { ok: false, error: 'reason-required' });
    assert.deepEqual(revalidate(snap, { ...input, reason: 'ok' }, NOW), { ok: false, error: 'evidence-required' });
    assert.deepEqual(revalidate(snap, { ...input, reason: 'ok', evidenceId: 'nope' }, NOW), { ok: false, error: 'stale-evidence' });
    const settled = { ...snap, assumptions: [{ ...a, status: 'current' as const }] };
    assert.deepEqual(revalidate(settled, { ...input, reason: 'ok', evidenceId: 'nope' }, NOW), { ok: false, error: 'nothing-to-confirm' });
    const ok = revalidate(snap, { ...input, reason: 'ok', evidenceId: evidenceIdOf(a) }, NOW);
    assert.ok(ok.ok);
    const change: Change = ok.value;
    assert.equal(change.audit.length, 1);
  });
});

describe('stale Resolve dialog (service)', () => {
  async function invalidatedPair() {
    const env = setup();
    for (const [text, key] of [['Refund window', 'refunds'], ['Other note', 'other']] as const) {
      const snap = await env.store.get('10001');
      const r = await captureAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', expectedRev: snap?.contract.rev ?? 0, text, pageId: '123', sectionKey: key });
      assert.ok(r.ok, JSON.stringify(r));
    }
    const rev = (await env.store.get('10001'))!.contract.rev;
    const inv = await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', decision: 'invalidated', reason: 'no longer true', expectedRev: rev });
    assert.ok(inv.ok);
    return env;
  }
  const resolve = (deps: Deps, p: { expectedRev: number; kind?: 'superseded' | 'retired'; supersededBy?: string }) =>
    resolveAssumption(deps, { issueId: '10001', accountId: 'acc-alice', assumptionId: 'a-1', kind: p.kind ?? 'superseded', ...(p.supersededBy ? { supersededBy: p.supersededBy } : {}), reason: 'closing', expectedRev: p.expectedRev });

  test('an old revision is rejected without changing anything', async () => {
    const env = await invalidatedPair();
    const rev = (await env.store.get('10001'))!.contract.rev;
    const before = await fingerprint(env);
    assert.deepEqual(await resolve(env.deps, { expectedRev: rev - 1, supersededBy: 'a-2' }), { ok: false, error: 'stale-revision' });
    assert.equal(await fingerprint(env), before);
  });

  test('the replacement being invalidated while the dialog is open is rejected, not recorded', async () => {
    const env = await invalidatedPair();
    const rev = (await env.store.get('10001'))!.contract.rev;
    const inv = await revalidateAssumption(env.deps, { issueId: '10001', accountId: 'acc-bob', assumptionId: 'a-2', decision: 'invalidated', reason: 'also wrong', expectedRev: rev });
    assert.ok(inv.ok);
    const fresh = (await env.store.get('10001'))!.contract.rev;
    const before = await fingerprint(env);
    // Fresh revision with the stale choice: the lifecycle state check still refuses it.
    assert.deepEqual(await resolve(env.deps, { expectedRev: fresh, supersededBy: 'a-2' }), { ok: false, error: 'bad-replacement' });
    assert.equal(await fingerprint(env), before);
  });

  test('a resolved assumption cannot be resolved again, and the repeat leaves one resolution event', async () => {
    const env = await invalidatedPair();
    const rev = (await env.store.get('10001'))!.contract.rev;
    assert.ok((await resolve(env.deps, { expectedRev: rev, supersededBy: 'a-2' })).ok);
    const before = await fingerprint(env);
    assert.deepEqual(await resolve(env.deps, { expectedRev: rev, supersededBy: 'a-2' }), { ok: false, error: 'stale-revision' });
    assert.deepEqual(await resolve(env.deps, { expectedRev: rev + 1, kind: 'retired' }), { ok: false, error: 'already-resolved' });
    assert.equal(await fingerprint(env), before);
    assert.equal((await env.store.audit('10001')).filter((e) => e.action === 'superseded').length, 1);
  });
});
