import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mapSearchResponse, searchBody } from '../../src/integration/jira.ts';

const issue = (over: Record<string, unknown> = {}) => ({ id: '10001', key: 'PAY-1', fields: { summary: 'Refund window', project: { key: 'PAY' }, status: { name: 'To Do' } }, ...over });

describe('JQL search response mapper', () => {
  test('maps a page of issues', () => {
    assert.deepEqual(mapSearchResponse(200, { issues: [issue()], isLast: true }), { kind: 'ok', issues: [{ id: '10001', key: 'PAY-1', summary: 'Refund window', project: 'PAY', jiraStatus: 'To Do' }] });
  });

  test('401 and 403 mean the user cannot search; 400 is a rejected batch; anything else is transient', () => {
    assert.equal(mapSearchResponse(401, {}).kind, 'unavailable');
    assert.equal(mapSearchResponse(403, {}).kind, 'unavailable');
    assert.equal(mapSearchResponse(400, { errorMessages: ['x'] }).kind, 'rejected');
    for (const s of [0, 404, 429, 500, 503]) assert.equal(mapSearchResponse(s, { issues: [] }).kind, 'transient', String(s));
    assert.equal(mapSearchResponse(200, undefined).kind, 'transient');
    assert.equal(mapSearchResponse(200, { issues: 'no' }).kind, 'transient');
  });

  test('a response that says there is more is transient, so issues are never silently missing', () => {
    assert.equal(mapSearchResponse(200, { issues: [issue()], isLast: false }).kind, 'transient');
    assert.equal(mapSearchResponse(200, { issues: [issue()], nextPageToken: 'abc' }).kind, 'transient');
  });

  test('malformed issues are dropped, not guessed at', () => {
    const r = mapSearchResponse(200, { issues: [issue({ id: 'x' }), issue({ key: 'bad' }), issue({ fields: {} }), issue({ fields: { project: { key: 'pay' } } }), null, 4, issue({ id: '10002', key: 'PAY-2' })] });
    assert.ok(r.kind === 'ok');
    assert.deepEqual(r.issues.map((i) => i.id), ['10002']);
  });

  test('over-long summary or status is replaced by an empty string', () => {
    const r = mapSearchResponse(200, { issues: [issue({ fields: { summary: 'x'.repeat(501), project: { key: 'PAY' }, status: { name: 'y'.repeat(101) } } })] });
    assert.ok(r.kind === 'ok');
    assert.equal(r.issues[0]?.summary, '');
    assert.equal(r.issues[0]?.jiraStatus, '');
  });

  test('the request asks for three fields and one page of 100', () => {
    assert.deepEqual(searchBody('id in (1)'), { jql: 'id in (1)', fields: ['summary', 'project', 'status'], maxResults: 100 });
  });
});
