import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Counts, IssueRow } from '../../src/contract/dashboard.ts';
import {
  decisionLabel, healthPercent, incompleteLines, INCOMPLETE_TEXT, issueHref, mergeRows, metrics, homeError, rowDetail, PROJECT_KEY, FILTER_OPTIONS,
  filterError, filtersActive, filterSummary, freshnessLabel, latestOnly, NO_FILTERS, payloadOf,
} from '../../src/ui/home-model.ts';

const counts = (o: Partial<Counts> = {}): Counts => ({ 'needs-revalidation': 0, 'source-deleted': 0, unverifiable: 0, invalidated: 0, current: 0, resolved: 0, ...o });
const row = (id: string, over: Partial<IssueRow> = {}): IssueRow => ({ issueId: id, key: `PAY-${id}`, summary: 's', project: 'PAY', jiraStatus: 'To Do', contract: 'current', active: 1, needsReview: 0, attention: 0, freshness: 'fresh', ...over });

describe('Home metrics', () => {
  test('each number is a real count, in a fixed order, with source-deleted shown on its own', () => {
    const m = metrics({ counts: counts({ current: 4, 'needs-revalidation': 2, 'source-deleted': 1, invalidated: 3, unverifiable: 5, resolved: 6 }), monitored: 15 });
    assert.deepEqual(m.map((x) => [x.id, x.value]), [['monitored', 15], ['current', 4], ['needs-review', 2], ['invalidated', 3], ['unverifiable', 5], ['source-deleted', 1], ['resolved', 6]]);
  });

  test('zero stays zero: nothing is invented for an empty installation', () => {
    assert.ok(metrics({ counts: counts(), monitored: 0 }).every((x) => x.value === 0));
  });

  test('every status has a meaningful colour, and none is green except Current', () => {
    const byId = Object.fromEntries(metrics({ counts: counts(), monitored: 0 }).map((x) => [x.id, x.appearance]));
    assert.deepEqual(byId, { monitored: 'neutral', current: 'success', 'needs-review': 'warning', invalidated: 'danger', unverifiable: 'warning', 'source-deleted': 'danger', resolved: 'neutral' });
  });
});

describe('incomplete scans', () => {
  test('every reason has one sentence, and the order is fixed', () => {
    assert.deepEqual(incompleteLines(['record-error', 'scan-cap']), [INCOMPLETE_TEXT['scan-cap'], INCOMPLETE_TEXT['record-error']]);
    assert.deepEqual(incompleteLines([]), []);
  });
});

describe('helpers', () => {
  test('issue links are built from a validated key only', () => {
    assert.equal(issueHref('PAY-12'), '/browse/PAY-12');
    for (const bad of ['', 'pay-1', 'PAY-1/../x', 'javascript:alert(1)', 'PAY-1?x=1', 'https://evil.example/PAY-1']) assert.equal(issueHref(bad), null, bad);
  });

  test('mergeRows keeps the first row per issue, in order', () => {
    const merged = mergeRows([row('1'), row('2')], [row('2', { active: 9 }), row('3')]);
    assert.deepEqual(merged.map((r) => [r.issueId, r.active]), [['1', 1], ['2', 1], ['3', 1]]);
  });

  test('row detail is plain and pluralised', () => {
    assert.equal(rowDetail({ active: 1, needsReview: 0 }), '1 active assumption');
    assert.equal(rowDetail({ active: 3, needsReview: 2 }), '3 active assumptions · 2 to review');
  });

  test('errors have fixed titles and unknown codes get a safe default', () => {
    assert.equal(homeError('transient').title, 'Jira did not respond');
    assert.equal(homeError('<script>').title, 'Something went wrong');
  });

  test('filters and labels cover every status the backend can return', () => {
    assert.deepEqual(FILTER_OPTIONS.map((o) => o.value), ['', 'needs-revalidation', 'source-deleted', 'unverifiable', 'invalidated', 'current', 'resolved']);
    assert.equal(decisionLabel('revalidated'), 'Confirmed still valid');
    assert.ok(PROJECT_KEY.test('PAY') && !PROJECT_KEY.test('pay'));
  });
});

describe('Dashboard filters', () => {
  test('no filters sends an empty request', () => {
    assert.deepEqual(payloadOf(NO_FILTERS), {});
    assert.equal(filtersActive(NO_FILTERS), false);
  });

  test('every active filter is sent, the key is normalised, empty fields are left out', () => {
    const f = { status: 'invalidated' as const, project: 'PAY', jiraStatus: 'In Progress', stale: true, key: ' pay-12 ' };
    assert.deepEqual(payloadOf(f), { contract: ['invalidated'], project: 'PAY', jiraStatus: 'In Progress', stale: true, key: 'PAY-12' });
    assert.equal(filtersActive(f), true);
  });

  test('invalid project or key input is reported and would not be sent as typed', () => {
    assert.match(filterError({ ...NO_FILTERS, project: 'pay-1' }) ?? '', /project key/);
    assert.match(filterError({ ...NO_FILTERS, key: 'PAY' }) ?? '', /full issue key/);
    assert.match(filterError({ ...NO_FILTERS, key: 'PAY-1" OR 1=1' }) ?? '', /full issue key/);
    assert.equal(filterError({ ...NO_FILTERS, key: 'pay-7', project: 'PAY' }), null);
  });

  test('only the newest request is current', () => {
    const g = latestOnly();
    const a = g.next(); const b = g.next();
    assert.equal(g.isCurrent(a), false);
    assert.equal(g.isCurrent(b), true);
  });

  test('freshness wording never invents a time', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    assert.equal(freshnessLabel({ freshness: 'stale' }, now), 'Source check overdue');
    assert.equal(freshnessLabel({ freshness: 'unknown' }, now), 'Source freshness unknown');
    assert.equal(freshnessLabel({ freshness: 'fresh' }, now), 'Sources checked');
    assert.match(freshnessLabel({ freshness: 'fresh', oldestCheck: '2026-01-09T00:00:00Z' }, now), /^Sources checked .*ago|^Sources checked yesterday/);
  });
});

describe('filterSummary', () => {
  test('is empty with no filters and names every applied one', () => {
    assert.equal(filterSummary(NO_FILTERS), '');
    assert.equal(
      filterSummary({ status: 'invalidated', project: 'PAY', jiraStatus: 'In Progress', stale: true, key: ' pay-1 ' }),
      'Filtered by issue key PAY-1, context status: Invalidated, project: PAY, Jira status: In Progress, stale sources only.',
    );
  });
});

describe('mergeRows urgency order across pages', () => {
  test('a more urgent row that arrives on a later page moves above less urgent loaded rows', () => {
    const merged = mergeRows([row('1', { key: 'CTX-2', contract: 'resolved' })], [row('2', { key: 'CTX-1', contract: 'needs-revalidation', needsReview: 1 })]);
    assert.deepEqual(merged.map((r) => r.key), ['CTX-1', 'CTX-2']);
  });
});

describe('healthPercent', () => {
  test('0, 50 and 100 percent, and nothing monitored', () => {
    assert.equal(healthPercent(0, 4), 0);
    assert.equal(healthPercent(2, 4), 50);
    assert.equal(healthPercent(4, 4), 100);
    assert.equal(healthPercent(0, 0), null);
  });
  test('rounding never shows 100 until every issue is current, nor 0 while one is', () => {
    assert.equal(healthPercent(199, 200), 99);
    assert.equal(healthPercent(1, 500), 1);
    assert.equal(healthPercent(1, 3), 33);
  });
});
