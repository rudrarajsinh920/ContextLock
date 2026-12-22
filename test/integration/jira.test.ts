// Pure mapper for GET /rest/api/3/issue/{issueIdOrKey} (scope read:jira-work). Called as the
// user, a 404 means "not found or no permission to view". Mocked: not live Jira behavior.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { issuePath, mapIssueResponse } from '../../src/integration/jira.ts';

describe('issuePath', () => {
  test('accepts an issue key or a numeric id and asks for one field only', () => {
    assert.equal(issuePath('PAY-12'), '/rest/api/3/issue/PAY-12?fields=summary');
    assert.equal(issuePath('10001'), '/rest/api/3/issue/10001?fields=summary');
  });

  test('refuses anything else (no path injection)', () => {
    assert.throws(() => issuePath('PAY-1/../x'));
    assert.throws(() => issuePath(''));
  });
});

describe('mapIssueResponse', () => {
  test('maps 200 to the id and key Jira returned', () => {
    assert.deepEqual(mapIssueResponse(200, { id: '10001', key: 'PAY-1', fields: {} }), { kind: 'issue', id: '10001', key: 'PAY-1' });
  });

  test('maps 401 and 404 to unavailable', () => {
    assert.deepEqual(mapIssueResponse(404, null), { kind: 'unavailable', httpStatus: 404 });
    assert.equal(mapIssueResponse(401, null).kind, 'unavailable');
  });

  test('maps 429, 5xx and malformed 200 bodies to transient', () => {
    assert.equal(mapIssueResponse(429, null).kind, 'transient');
    assert.equal(mapIssueResponse(500, null).kind, 'transient');
    assert.equal(mapIssueResponse(200, { id: 10001, key: 'PAY-1' }).kind, 'transient');
  });
});
