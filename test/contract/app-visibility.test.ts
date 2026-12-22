// Pins how ContextLock behaves when a page can be read by the user who pins it but not by the app that
// re-checks it in the background (for example a page restriction or an organization app-access rule).
// The fake platform answers 404 to the app; it proves ContextLock's handling of that answer, not the cause of any live case.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { captureAssumption, getStatus, observePage, type Deps } from '../../src/contract/service.ts';
import { MemoryContractStore } from '../../src/contract/store.ts';
import type { PageFetch } from '../../src/integration/ports.ts';

const body = '<h1>Refund policy</h1><p>Refunds are accepted within 7 days of purchase.</p>';
const page: PageFetch = { kind: 'page', pageId: '6520833', version: 4, status: 'current', title: 'Spec', body };

function world(appCanRead: { value: boolean }) {
  const deps: Deps = {
    store: new MemoryContractStore({ pageSize: 2 }),
    confluence: {
      async getPage(pageId, as) { return as === 'app' && !appCanRead.value ? { kind: 'unavailable', pageId, httpStatus: 404 } : page; },
      async getPageTitles() { return new Map([['6520833', 'Spec']]); },
    },
    permissions: { async canEditIssue() { return true; }, async readablePages(ids) { return new Set(ids); } },
    jira: { async getIssue() { return { kind: 'issue', id: '10001', key: 'CTX-3' }; } },
    now: () => '2026-12-13T08:00:00.000Z',
    newId: () => 'a-1',
  };
  return deps;
}

const pin = (deps: Deps) => captureAssumption(deps, {
  issueId: '10001', accountId: 'acc-admin', expectedRev: 0, text: 'Refunds are accepted within 7 days of purchase.', pageId: '6520833', sectionKey: 'refund policy',
});

async function view(deps: Deps) {
  const r = await getStatus(deps, 'CTX-3');
  assert.ok(r.ok);
  return r.value.assumptions[0]!;
}

describe('a page the user can read but the app cannot', () => {
  test('pinning succeeds, then the background re-check makes it unverifiable (source-unavailable) and records no check time', async () => {
    const deps = world({ value: false });
    const r = await pin(deps);
    assert.ok(r.ok, JSON.stringify(r));
    const a = await view(deps);
    assert.equal(a.status, 'unverifiable');
    assert.equal(a.unverifiableReason, 'source-unavailable');
    assert.equal(a.sourceCheckedAt, undefined, 'a failed app read must not count as a check');
    assert.equal(a.redacted, false, 'the admin can read the page, so its details are shown');
    assert.equal(a.pageVersion, 4);
  });

  test('a later reconcile while the app is still blocked changes nothing and still records no check', async () => {
    const deps = world({ value: false });
    await pin(deps);
    await observePage(deps, '6520833');
    const a = await view(deps);
    assert.equal(a.status, 'unverifiable');
    assert.equal(a.sourceCheckedAt, undefined);
  });

  test('once the app can read the page again, the next check restores it with a check time (no code change needed)', async () => {
    const access = { value: false };
    const deps = world(access);
    await pin(deps);
    access.value = true;
    await observePage(deps, '6520833');
    const a = await view(deps);
    assert.equal(a.status, 'current');
    assert.equal(a.sourceCheckedAt, '2026-12-13T08:00:00.000Z');
  });
});
