// M14.1c: Blast Radius. Which authorized issues depend on one section, and what may be said about it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { capture, capturePage } from '../../src/anchoring/anchor.ts';
import { getBlastRadius, parseBlastRequest, type BlastRadiusView, type BlastRequest } from '../../src/contract/blast.ts';
import { getGraph } from '../../src/contract/graph.ts';
import type { Deps } from '../../src/contract/service.ts';
import { resolverHandlers } from '../../src/forge/resolvers.ts';
import { addAssumption, applyObservation, emptySnapshot, resolve, revalidate } from '../../src/contract/lifecycle.ts';
import type { Change } from '../../src/contract/model.ts';
import { assumptionKey, MemoryContractStore, type ContractStore } from '../../src/contract/store.ts';
import { EntityContractStore } from '../../src/forge/store.ts';
import { decide, depsFor, EDITOR, NOW, READER, type FakeOptions, type Profile } from '../fixtures/dashboard-world.ts';
import { FakeKvs } from '../fixtures/fake-kvs.ts';

const PAGE = '200';
const body = (first = 'First rule.', second = 'Second rule.', other = 'Other text.') =>
  `<h1>Rules</h1><p>${first}</p><h1>Rules</h1><p>${second}</p><h1>Other</h1><p>${other}</p>`;
const user = { kind: 'user', accountId: 'acc-seed' } as const;
const RULES: BlastRequest = { pageId: PAGE, scope: 'section', sectionKey: 'rules', occurrence: 1 };
const WHOLE_PAGE: BlastRequest = { pageId: PAGE, scope: 'page', sectionKey: '', occurrence: 1 };
const COVERAGE = { kind: 'bounded-preview', pageIndexRows: 300, issues: 25, searchCalls: 40 };

async function commit(store: ContractStore, change: Change | null): Promise<void> {
  assert.ok(change);
  assert.equal(await store.commit(change), 'committed');
}
async function add(store: ContractStore, issueId: string, id: string, key = 'rules', occurrence = 1, page = PAGE, text = `Assumption ${issueId} ${id}`) {
  const snap = (await store.get(issueId)) ?? emptySnapshot(issueId, NOW);
  const r = addAssumption(snap, { id, text, expectedRev: snap.contract.rev, actor: user,
    source: { kind: 'confluence-page', pageId: page, pageVersion: 3, anchor: key === '' ? capturePage(body()) : capture(body(), key, occurrence) } }, NOW);
  assert.ok(r.ok, JSON.stringify(r));
  await commit(store, r.value);
}
/** The page is at version 4 with this body; the issue's contract takes it in. */
async function edit(store: ContractStore, issueId: string, html: string) {
  const change = applyObservation((await store.get(issueId))!, { kind: 'page', pageId: PAGE, version: 4, status: 'current', body: html }, NOW);
  if (change) await commit(store, change);
}
async function close(store: ContractStore, issueId: string, assumptionId: string, kind: 'retired' | 'superseded' = 'retired', supersededBy?: string) {
  await decide(store, issueId, assumptionId, 'invalidated', 'No longer true');
  const snap = (await store.get(issueId))!;
  const r = resolve(snap, { assumptionId, kind, ...(supersededBy ? { supersededBy } : {}), reason: 'Closed', actor: user, expectedRev: snap.contract.rev }, NOW);
  assert.ok(r.ok);
  await commit(store, r.value);
}

/** PAY-1 and PAY-2 and HID-1 pin Rules #1, PAY-10 pins Rules #2, PAY-7 pins Other. */
async function world<S extends ContractStore = MemoryContractStore>(store: S = new MemoryContractStore() as ContractStore as S): Promise<S> {
  await add(store, '10001', 'a-1');
  await add(store, '10002', 'a-1');
  await add(store, '10010', 'a-1', 'rules', 2);
  await add(store, '10007', 'a-1', 'other');
  await add(store, '10006', 'a-1', 'rules', 1, PAGE, 'SECRET-ASSUMPTION-HID');
  await store.markChecked(PAGE, NOW);
  return store;
}

async function blast(store: ContractStore, req = RULES, profile: Profile = EDITOR, o: FakeOptions = {}) {
  const deps = depsFor(store, profile, o);
  const r = await getBlastRadius(deps, req) as BlastRadiusView;
  assert.ok(r.ok, JSON.stringify(r));
  return { r, deps };
}
const keys = (r: BlastRadiusView) => r.issues.map((i) => i.key);
const rows = (r: BlastRadiusView) => r.issues.flatMap((i) => i.assumptions.map((a) => `${i.key} ${a.id} ${a.dependency} ${a.status}${a.requiresReview ? ' REVIEW' : ''}`));
const c = (assumptions: number, issues: number) => ({ assumptions, issues });

describe('blast radius: section identity', () => {
  test('issues sharing one section are listed once each, in key order', async () => {
    const { r } = await blast(await world());
    assert.deepEqual(keys(r), ['HID-1', 'PAY-1', 'PAY-2']);
    assert.deepEqual(r.counts, { total: c(3, 3), active: c(3, 3), requiresReview: c(0, 0), historical: c(0, 0) });
    assert.deepEqual(r.source, { pageId: PAGE, scope: 'section', sectionKey: 'rules', occurrence: 1, latestObservedVersion: 3, checkedAt: NOW });
    assert.deepEqual([r.truncated, r.incomplete], [false, false]);
  });

  test('duplicate headings and unrelated sections are isolated, and only dependants reach Jira', async () => {
    const store = await world();
    const two = await blast(store, { ...RULES, occurrence: 2 });
    assert.deepEqual(keys(two.r), ['PAY-10']);
    assert.deepEqual(two.deps.calls.search, ['id in (10010)']);
    assert.deepEqual(keys((await blast(store, { ...RULES, sectionKey: 'other' })).r), ['PAY-7']);
    assert.deepEqual(keys((await blast(store, { ...RULES, sectionKey: 'Rules' })).r), [], 'the key is compared exactly');
    assert.deepEqual(keys((await blast(store, WHOLE_PAGE)).r), []);
  });

  test('a whole-page request lists whole-page anchors only', async () => {
    const store = await world();
    await add(store, '10020', 'a-1', '');
    assert.deepEqual(keys((await blast(store, WHOLE_PAGE)).r), ['PAY-20']);
    assert.ok(!keys((await blast(store)).r).includes('PAY-20'));
  });

  test('a section anchor with an empty key is never grouped with the whole page', async () => {
    // The validator refuses such a record. The match also checks the scope, so it does not rely on that alone.
    const store = await world();
    await add(store, '10020', 'a-1', '');
    const real = (await store.assumptionsOf('10020'))[0]!;
    const odd = { ...real, issueId: '10001', source: { ...real.source, anchor: { ...real.source.anchor, scope: 'section' as const } } };
    store.assumptionsForPage = async () => ({ assumptions: [odd, real], unreadable: [] });
    const stored = store.assumptionsOf.bind(store);
    store.assumptionsOf = async (id) => (id === '10001' ? [odd] : stored(id));
    assert.deepEqual(keys((await blast(store, WHOLE_PAGE)).r), ['PAY-20']);
  });

  test('a heading with no text cannot be pinned, so no stored section can collide with the whole page', async () => {
    const anchor = capture('<h1></h1><p>Untitled.</p>', '');
    assert.equal(anchor.scope, 'section');
    const added = addAssumption(emptySnapshot('10001', NOW), { id: 'a-1', text: 't', expectedRev: 0, actor: user,
      source: { kind: 'confluence-page', pageId: PAGE, pageVersion: 3, anchor } }, NOW);
    assert.ok(added.ok);
    await assert.rejects(async () => new MemoryContractStore().commit(added.value!), /section anchor needs a key/);
  });

  test('the same section key on another page is not a dependant', async () => {
    const store = await world();
    await add(store, '10020', 'a-1', 'rules', 1, '300');
    assert.deepEqual(keys((await blast(store)).r), ['HID-1', 'PAY-1', 'PAY-2']);
  });
});

describe('blast radius: follow-up key', () => {
  test('a follow-up key naming an issue the viewer cannot list is not returned', async () => {
    const store = await world();
    const snap = (await store.get('10001'))!;
    const inv = revalidate(snap, { assumptionId: 'a-1', decision: 'invalidated', reason: 'Wrong', followUpIssueKey: 'SECRET-9', actor: user, expectedRev: snap.contract.rev }, NOW);
    assert.ok(inv.ok);
    await commit(store, inv.value);
    const { r } = await blast(store, RULES, READER);
    assert.ok(r.issues.some((i) => i.assumptions.some((a) => a.status === 'invalidated')), 'the invalidated row is still listed');
    assert.ok(!JSON.stringify(r).includes('SECRET-9'), 'a key the viewer cannot browse must not appear');
  });
});

describe('blast radius: change detection and history', () => {
  test('unchanged source: nothing requires review and the pinned excerpt is the evidence', async () => {
    const { r } = await blast(await world());
    assert.equal(r.counts.requiresReview.assumptions, 0);
    assert.deepEqual(r.evidence, [{ id: 'e1', excerpt: 'First rule.' }]);
    assert.ok(r.issues.every((i) => i.assumptions[0]!.evidence === 'e1'), 'identical evidence is listed once');
  });

  test('an edit elsewhere on the page moves the version but flags nothing', async () => {
    const store = await world();
    for (const id of ['10001', '10002', '10006']) await edit(store, id, body('First rule.', 'Second rule.', 'Edited.'));
    const { r } = await blast(store);
    assert.equal(r.counts.requiresReview.assumptions, 0);
    assert.deepEqual([r.issues[1]!.assumptions[0]!.pinnedVersion, r.issues[1]!.assumptions[0]!.observedVersion, r.source.latestObservedVersion], [3, 4, 4]);
  });

  test('a changed section requires review, with the diff and both versions', async () => {
    const store = await world();
    for (const id of ['10001', '10002']) await edit(store, id, body('First rule, changed.'));
    const { r } = await blast(store);
    assert.deepEqual(rows(r), ['HID-1 a-1 active current', 'PAY-1 a-1 active needs-revalidation REVIEW', 'PAY-2 a-1 active needs-revalidation REVIEW']);
    assert.deepEqual(r.counts.requiresReview, c(2, 2));
    const [hid, pay1, pay2] = r.issues.map((i) => i.assumptions[0]!);
    assert.equal(pay1!.evidence, pay2!.evidence);
    assert.notEqual(pay1!.evidence, hid!.evidence);
    const e = r.evidence.find((x) => x.id === pay1!.evidence)!;
    assert.equal(e.excerpt, undefined);
    assert.deepEqual([e.change!.reason, e.change!.observedVersion], ['section-changed', 4]);
    assert.ok(e.change!.diff!.ops.some((op) => op.op === 'insert' && op.text.includes('changed')));
  });

  test('retired and superseded assumptions are history, never active impact', async () => {
    const store = await world();
    await add(store, '10001', 'a-2');
    await add(store, '10001', 'a-3');
    await add(store, '10001', 'a-4');
    await close(store, '10001', 'a-1');
    await close(store, '10001', 'a-3', 'superseded', 'a-2');
    await decide(store, '10001', 'a-4', 'invalidated', 'Wrong');
    await close(store, '10002', 'a-1');
    for (const id of ['10001', '10002', '10006']) await edit(store, id, body('First rule, changed.'));
    const { r } = await blast(store);
    assert.deepEqual(rows(r), [
      'HID-1 a-1 active needs-revalidation REVIEW',
      'PAY-1 a-1 historical invalidated', 'PAY-1 a-2 active needs-revalidation REVIEW', 'PAY-1 a-3 historical invalidated',
      'PAY-1 a-4 active invalidated',
      'PAY-2 a-1 historical invalidated',
    ]);
    assert.deepEqual(r.counts, { total: c(6, 3), active: c(3, 2), requiresReview: c(2, 2), historical: c(3, 2) });
    assert.equal(r.issues[1]!.assumptions[2]!.resolution!.supersededBy, 'a-2');
    assert.equal(r.issues[1]!.assumptions[0]!.resolution!.kind, 'retired');
  });

  test('an overdue source check reads as unverifiable, not as requiring review', async () => {
    const store = await world();
    await store.markChecked(PAGE, '2026-12-13T05:00:00.000Z');
    const { r } = await blast(store);
    assert.deepEqual(r.issues.map((i) => [i.assumptions[0]!.status, i.assumptions[0]!.unverifiableReason, i.assumptions[0]!.requiresReview]),
      Array(3).fill(['unverifiable', 'check-overdue', false]));
  });
});

describe('blast radius: authorization and disclosure', () => {
  /** The same world without anything HID-1 ever pinned. */
  async function without(store: MemoryContractStore = new MemoryContractStore()) {
    await add(store, '10001', 'a-1');
    await add(store, '10002', 'a-1');
    await add(store, '10010', 'a-1', 'rules', 2);
    await add(store, '10007', 'a-1', 'other');
    await store.markChecked(PAGE, NOW);
    return store;
  }

  test('a hidden issue leaves no trace: the reply equals a world where it does not exist', async () => {
    const hidden = await world();
    await edit(hidden, '10006', body('SECRET-CHANGED'));
    const { r } = await blast(hidden, RULES, READER);
    assert.deepEqual(r, (await blast(await without(), RULES, READER)).r);
    assert.doesNotMatch(JSON.stringify(r), /SECRET-|HID|10006/);
  });

  test('a section pinned only by hidden issues is answered like a section nobody pins', async () => {
    const store = new MemoryContractStore();
    await add(store, '10006', 'a-1');
    await store.markChecked(PAGE, NOW);
    const hidden = (await blast(store, RULES, READER)).r;
    const none = (await blast(new MemoryContractStore(), RULES, READER)).r;
    assert.deepEqual(hidden, none);
    assert.deepEqual(none.source, { pageId: PAGE, scope: 'section', sectionKey: 'rules', occurrence: 1 });
    assert.deepEqual([none.issues, none.evidence], [[], []]);
  });

  test('a Jira outage looks the same whether or not hidden issues pin the section', async () => {
    const store = new MemoryContractStore();
    await add(store, '10006', 'a-1');
    for (const [answer, error] of [[{ kind: 'transient', httpStatus: 503 }, 'transient'], [{ kind: 'unavailable', httpStatus: 403 }, 'forbidden']] as const) {
      for (const s of [store, new MemoryContractStore()]) {
        assert.deepEqual(await getBlastRadius(depsFor(s, READER, { override: () => answer }), RULES), { ok: false, error });
      }
    }
  });

  test('an unreadable page is not-found before anything is read, pinned or not', async () => {
    const reader: Profile = { ...READER, readable: () => false };
    for (const store of [await world(), new MemoryContractStore()]) {
      let reads = 0;
      store.assumptionsForPage = async () => { reads++; return { assumptions: [], unreadable: [] }; };
      const deps = depsFor(store, reader);
      deps.confluence = { getPageTitles: async () => { reads++; return new Map(); } };
      assert.deepEqual(await getBlastRadius(deps, RULES), { ok: false, error: 'not-found' });
      assert.deepEqual([reads, deps.calls.search], [0, []]);
    }
  });

  test('revoking a permission takes effect on the next request', async () => {
    const store = await world();
    let canRead = true; let canBrowse = true;
    const deps = depsFor(store, { ...EDITOR, readable: () => canRead, browse: (p) => canBrowse || p !== 'HID' });
    assert.equal(((await getBlastRadius(deps, RULES)) as BlastRadiusView).issues.length, 3);
    canBrowse = false;
    assert.deepEqual(keys((await getBlastRadius(deps, RULES)) as BlastRadiusView), ['PAY-1', 'PAY-2']);
    canRead = false;
    assert.deepEqual(await getBlastRadius(deps, RULES), { ok: false, error: 'not-found' });
  });

  test('hidden rows outside the bounded lookup set no flag', async () => {
    const store = await world(new MemoryContractStore({ pageSize: 2 }));
    for (let i = 2; i <= 9; i++) await add(store, '10006', `b-${i}`);
    const { r } = await blast(store, RULES, READER);
    assert.deepEqual([keys(r), r.truncated, r.incomplete], [['PAY-1', 'PAY-2'], false, false]);
  });
});

describe('blast radius: a bounded preview', () => {
  test('says so identically whether there is nothing, only hidden records, or a full list', async () => {
    const hiddenOnly = new MemoryContractStore({ pageSize: 1 });
    for (let i = 1; i <= 5; i++) await add(hiddenOnly, '10006', `b-${i}`);
    const over = many(30);
    const replies = [
      (await blast(new MemoryContractStore(), RULES, READER)).r,
      (await blast(hiddenOnly, RULES, READER)).r,
      (await blast(await world(), RULES, EDITOR)).r,
      (await blast(await over.store, RULES, EDITOR, { override: over.override })).r,
    ];
    for (const r of replies) assert.deepEqual(r.coverage, COVERAGE);
    assert.deepEqual(replies[1], replies[0]);
  });

  test('a visible dependant behind the window is left out without a flag', async () => {
    const store = new MemoryContractStore({ pageSize: 2 });
    for (let i = 1; i <= 6; i++) await add(store, '10006', `b-${i}`);
    await add(store, '10001', 'a-1');
    const { r } = await blast(store, RULES, READER);
    assert.deepEqual([keys(r), r.truncated, r.incomplete, r.coverage], [[], false, false, COVERAGE]);
  });
});

describe('blast radius: failures and bounds', () => {
  test('an unreadable record on a visible issue is disclosed; on a hidden one it changes nothing', async () => {
    const view = async (corrupt?: string) => {
      const kvs = new FakeKvs();
      const store = await world(new EntityContractStore(kvs));
      if (corrupt) kvs.data.get('assumption')!.get(assumptionKey(corrupt, 'a-1'))!['json'] = '{"id":';
      return (await blast(store, RULES, READER)).r;
    };
    const clean = await view();
    const visible = await view('10002');
    assert.deepEqual([keys(visible), visible.incomplete], [['PAY-1'], true]);
    assert.deepEqual(await view('10006'), clean);
  });

  test('a broken index row whose issue id is not an id changes nothing', async () => {
    const store = await world();
    const clean = (await blast(store)).r;
    store.writeRaw('assumption', 'junk:a-1', JSON.stringify({ issueId: 'junk', source: { pageId: PAGE } }));
    assert.deepEqual((await blast(store)).r, clean);
  });

  test('a storage failure is an error, never a smaller answer', async () => {
    const store = await world();
    store.assumptionsOf = async () => { throw new Error('storage down'); };
    await assert.rejects(getBlastRadius(depsFor(store, EDITOR), RULES), /storage down/);
  });

  test('a page title is added when it can be read and left out when the lookup fails', async () => {
    const store = await world();
    const deps = depsFor(store, EDITOR);
    deps.confluence = { getPageTitles: async () => new Map([[PAGE, 'Handbook']]) };
    assert.equal(((await getBlastRadius(deps, RULES)) as BlastRadiusView).source.pageTitle, 'Handbook');
    deps.confluence = { getPageTitles: async () => { throw new Error('down'); } };
    const r = (await getBlastRadius(deps, RULES)) as BlastRadiusView;
    assert.deepEqual([r.ok, r.source.pageTitle], [true, undefined]);
  });

  test('one failed Jira batch of several says incomplete', async () => {
    const { store, override } = many(150);
    const { r } = await blast(await store, RULES, EDITOR, { override: (jql, call) => (call === 2 ? { kind: 'transient', httpStatus: 500 } : override(jql)) });
    assert.equal(r.incomplete, true);
  });

  test('more than 25 authorized issues are truncated to the first 25 by key', async () => {
    const { store, override } = many(30);
    const { r } = await blast(await store, RULES, EDITOR, { override });
    assert.deepEqual([r.issues.length, r.truncated, r.incomplete, r.counts.total.issues], [25, true, false, 25]);
    assert.deepEqual([keys(r)[0], keys(r)[24]], ['PAY-101', 'PAY-125']);
    const exact = many(25);
    assert.equal((await blast(await exact.store, RULES, EDITOR, { override: exact.override })).r.truncated, false);
  });

  test('large evidence is left out, and said so, and counts and references stay whole', async () => {
    const { override } = many(25);
    const store = new MemoryContractStore();
    const long = (seed: string) => `<h1>Rules</h1><p>${seed} ${'\u0001'.repeat(2000)}</p>`;
    for (let i = 1; i <= 25; i++) {
      const issue = String(20000 + i);
      for (let n = 0; n < 10; n++) {
        const snap = (await store.get(issue)) ?? emptySnapshot(issue, NOW);
        const added = addAssumption(snap, { id: `a-${n}`, text: '字'.repeat(500), expectedRev: snap.contract.rev, actor: user,
          source: { kind: 'confluence-page', pageId: PAGE, pageVersion: 3, anchor: capture(long(`${i}.${n}`), 'rules') } }, NOW);
        assert.ok(added.ok, JSON.stringify(added));
        await commit(store, added.value);
      }
      await edit(store, issue, long('new'));
    }
    const { r } = await blast(store, RULES, EDITOR, { override });
    assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 4_000_000);
    assert.deepEqual([r.truncated, r.counts.requiresReview.assumptions], [true, 250], 'counts stay whole');
    assert.ok(r.evidence.some((e) => e.omitted) && r.evidence.some((e) => e.change));
    const ids = new Set(r.evidence.map((e) => e.id));
    assert.ok(r.issues.every((i) => i.assumptions.every((a) => ids.has(a.evidence))));
  });

  test('the largest reply the resolver can send, wrapper included, stays at or under 4,000,000 bytes', async () => {
    // Longest values the validators and mappers let through, in characters that JSON writes as six bytes.
    const fill = (n: number) => '\u0001'.repeat(n);
    const heading = `r${fill(1999)}`;
    const long = (seed: string) => `<h1>${heading}</h1><p>${seed} ${fill(2000)}</p>`;
    const assumption = (n: number) => `a-${n}`.padEnd(100, '\u2028'); // the widest character a storage key allows
    // One large window stands for rows of all 25 issues falling inside the lookup.
    const store = new MemoryContractStore({ pageSize: 1000 });
    for (let i = 1; i <= 25; i++) {
      const issue = String(20000 + i);
      const pinLong = async (n: number) => {
        const snap = (await store.get(issue)) ?? emptySnapshot(issue, NOW);
        const added = addAssumption(snap, { id: assumption(n), text: fill(500), expectedRev: snap.contract.rev, actor: user,
          source: { kind: 'confluence-page', pageId: PAGE, pageVersion: 3, anchor: capture(long(`${i}.${n}`), heading) } }, NOW);
        assert.ok(added.ok, JSON.stringify(added));
        await commit(store, added.value);
      };
      for (let n = 20; n < 29; n++) await pinLong(n);
      for (let n = 0; n < 20; n++) { await pinLong(n); await close(store, issue, assumption(n), 'superseded', assumption(20)); }
      await pinLong(29);
      await edit(store, issue, long('new'));
    }
    const deps = depsFor(store, EDITOR, { override: (jql) => ({ kind: 'ok' as const, issues: jql.match(/\d+/g)!.map((x) =>
      ({ id: x, key: `PAY-${x}`, summary: fill(500), project: 'PAY', jiraStatus: fill(100) })) }) });
    deps.confluence = { getPageTitles: async () => new Map([[PAGE, fill(255)]]) };
    const h = resolverHandlers(() => deps as unknown as Deps, () => deps) as Record<string, any>;
    const reply = await h['getBlastRadius']({ payload: { ...RULES, sectionKey: heading }, context: { accountId: EDITOR.accountId } });
    assert.equal(reply.ok, true);
    const bytes = Buffer.byteLength(JSON.stringify(reply));
    assert.ok(bytes <= 4_000_000, String(bytes));
    const v = reply.value as BlastRadiusView;
    assert.deepEqual([v.truncated, v.counts.total, v.counts.historical], [true, c(750, 25), c(500, 25)]);
    const ids = new Set(v.evidence.map((e) => e.id));
    assert.equal(ids.size, v.evidence.length);
    assert.ok(v.evidence.some((e) => e.omitted));
    assert.ok(v.issues.every((i) => i.assumptions.every((a) => ids.has(a.evidence))));
  });

  test('a spent time budget reads nothing more and says incomplete', async () => {
    let t = 0;
    const { r, deps } = await blast(await world(), RULES, EDITOR, { clock: () => (t += 20_000) });
    assert.deepEqual([r.issues, r.incomplete, deps.calls.search], [[], true, []]);
  });

  test('a budget spent after the Jira gate stops the issue reads', async () => {
    let t = 0;
    const store = await world();
    const deps = depsFor(store, EDITOR, { clock: () => t });
    const search = deps.jira.searchIssues.bind(deps.jira);
    deps.jira.searchIssues = async (jql, as) => { t = 20_000; return search(jql, as); };
    const r = (await getBlastRadius(deps, RULES)) as BlastRadiusView;
    assert.deepEqual([r.issues, r.incomplete], [[], true]);
  });

  test('the reply does not depend on the order storage returns records', async () => {
    const forward = await world();
    await add(forward, '10001', 'a-2');
    const backward = new MemoryContractStore();
    await add(backward, '10006', 'a-1', 'rules', 1, PAGE, 'SECRET-ASSUMPTION-HID');
    await add(backward, '10002', 'a-1');
    await add(backward, '10001', 'a-2');
    await add(backward, '10001', 'a-1');
    await backward.markChecked(PAGE, NOW);
    for (const s of [forward, backward]) for (const id of ['10001', '10002']) await edit(s, id, body('First rule, changed.'));
    const stored = backward.assumptionsOf.bind(backward);
    backward.assumptionsOf = async (id) => (await stored(id)).sort((x, y) => y.id.localeCompare(x.id));
    assert.deepEqual((await blast(backward)).r, (await blast(forward)).r);
  });

  test('it writes nothing and the dependency graph of the same world is unchanged by it', async () => {
    const store = await world();
    const before = await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-1' });
    let writes = 0;
    store.commit = async () => { writes++; return 'committed'; };
    store.markChecked = async () => { writes++; };
    await blast(store);
    assert.equal(writes, 0);
    assert.deepEqual(await getGraph(depsFor(store, EDITOR), { issueKey: 'PAY-1' }), before);
  });
});

/** n issues PAY-101.. on Rules #1, with a Jira fake that knows them (the shared fake knows only its eight). */
function many(n: number) {
  const id = (i: number) => String(20000 + i);
  const store = (async () => {
    const s = new MemoryContractStore({ pageSize: 100 });
    for (let i = n; i >= 1; i--) await add(s, id(i), 'a-1');
    await s.markChecked(PAGE, NOW);
    return s;
  })();
  const override = (jql: string) => ({ kind: 'ok' as const, issues: jql.match(/\d+/g)!.map((x) => ({ id: x, key: `PAY-${Number(x) - 19900}`, summary: 's', project: 'PAY', jiraStatus: 'To Do' })) });
  return { store, override };
}

describe('blast radius: request validation', () => {
  test('accepts an exact section and the whole page', () => {
    const section = { pageId: '200', scope: 'section', sectionKey: 'a > b', occurrence: 2 };
    assert.deepEqual(parseBlastRequest(section), section);
    assert.deepEqual(parseBlastRequest(WHOLE_PAGE), WHOLE_PAGE);
    assert.equal(parseBlastRequest({ ...section, occurrence: 1000 })!.occurrence, 1000);
  });
  test('rejects everything else', () => {
    const bad = [
      { pageId: undefined }, { pageId: 200 }, { pageId: '' }, { pageId: '2a' }, { pageId: '1'.repeat(21) },
      { scope: undefined }, { scope: 'document' }, { scope: 'page' }, { sectionKey: '' },
      { sectionKey: undefined }, { sectionKey: 5 }, { sectionKey: null }, { sectionKey: 'x'.repeat(2001) },
      { occurrence: undefined }, { occurrence: 0 }, { occurrence: 1.5 }, { occurrence: '1' }, { occurrence: 1001 }, { occurrence: NaN },
    ];
    for (const patch of bad) assert.equal(parseBlastRequest({ ...RULES, ...patch }), null, JSON.stringify(patch));
    assert.equal(parseBlastRequest({ ...WHOLE_PAGE, occurrence: 2 }), null);
    assert.equal(parseBlastRequest({ ...WHOLE_PAGE, sectionKey: 'rules' }), null);
  });
});
