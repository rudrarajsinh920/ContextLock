// Pure mappers at the Confluence boundary. Payload shapes follow the Forge docs examples;
// these tests do NOT prove live Forge or Confluence behavior.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mapPageResponse, mapPageTitles, pagePath, pageTitlesPath, parsePageEvent } from '../../src/integration/confluence.ts';

// Trimmed from the documented avi:confluence:* page payload (events-reference/confluence).
const event = (over: Record<string, unknown> = {}) => ({
  eventType: 'avi:confluence:updated:page',
  atlassianId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  eventCreatedDate: '2021-01-20T06:29:21.907Z',
  suppressNotifications: false,
  selfGenerated: false,
  updateTrigger: 'edit_page',
  content: { id: '838205441', type: 'page', status: 'current', title: 'A brand new page', version: { number: 4, when: 'x', by: {} } },
  ...over,
});

describe('parsePageEvent', () => {
  test('reads the page id from an update event', () => {
    assert.deepEqual(parsePageEvent(event()), { eventType: 'avi:confluence:updated:page', pageId: '838205441' });
  });

  test('accepts permissions_updated (access may have been lost)', () => {
    assert.equal(parsePageEvent(event({ eventType: 'avi:confluence:permissions_updated:page' }))?.pageId, '838205441');
  });

  for (const eventType of ['avi:confluence:started:page', 'avi:confluence:snapshotted:page', 'avi:confluence:published:page']) {
    test(`accepts live doc edits: ${eventType}`, () => {
      const live = event({ eventType, content: { id: '838205441', type: 'page', subType: 'live', status: 'current' } });
      assert.equal(parsePageEvent(live)?.pageId, '838205441');
    });
  }

  test('ignores events ContextLock does not subscribe to', () => {
    assert.equal(parsePageEvent(event({ eventType: 'avi:confluence:liked:page' })), null);
  });

  test('ignores blog posts and comments', () => {
    assert.equal(parsePageEvent(event({ content: { id: '1', type: 'blogpost' } })), null);
  });

  test('ignores self-generated events', () => {
    assert.equal(parsePageEvent(event({ selfGenerated: true })), null);
  });

  test('rejects a malformed payload instead of guessing', () => {
    assert.equal(parsePageEvent(null), null);
    assert.equal(parsePageEvent(event({ content: { id: '../1', type: 'page' } })), null);
    assert.equal(parsePageEvent(event({ content: { id: 42, type: 'page' } })), null);
  });
});

describe('pagePath', () => {
  test('builds the v2 path with the storage body', () => {
    assert.equal(pagePath('123'), '/wiki/api/v2/pages/123?body-format=storage');
  });

  test('refuses a non-numeric id (no path injection)', () => {
    assert.throws(() => pagePath('123/../../x'));
  });
});

describe('mapPageResponse', () => {
  const ok = { id: '123', status: 'current', title: 'Spec', version: { number: 7 }, body: { storage: { value: '<p>x</p>', representation: 'storage' } } };

  test('maps a 200 response to a page observation', () => {
    assert.deepEqual(mapPageResponse('123', 200, ok), { kind: 'page', pageId: '123', version: 7, status: 'current', title: 'Spec', body: '<p>x</p>' });
  });

  test('maps 404 to unavailable: the API uses 404 for missing AND forbidden', () => {
    assert.deepEqual(mapPageResponse('123', 404, null), { kind: 'unavailable', pageId: '123', httpStatus: 404 });
  });

  test('maps 401 and 403 to unavailable', () => {
    assert.equal(mapPageResponse('123', 401, null).kind, 'unavailable');
    assert.equal(mapPageResponse('123', 403, null).kind, 'unavailable');
  });

  test('maps 429 and 5xx to a transient error so the event can be retried', () => {
    assert.deepEqual(mapPageResponse('123', 429, null), { kind: 'transient', pageId: '123', httpStatus: 429 });
    assert.equal(mapPageResponse('123', 503, null).kind, 'transient');
  });

  test('treats a 200 without a storage body as transient, never as an empty page', () => {
    assert.equal(mapPageResponse('123', 200, { ...ok, body: {} }).kind, 'transient');
  });

  test('treats a 200 for a different page id as transient', () => {
    assert.equal(mapPageResponse('123', 200, { ...ok, id: '999' }).kind, 'transient');
  });
});

describe('page titles (bulk v2 GET)', () => {
  test('the path joins validated ids; an invalid id or count throws', () => {
    assert.equal(pageTitlesPath(['123', '456']), '/wiki/api/v2/pages?id=123,456&limit=250');
    assert.throws(() => pageTitlesPath(['123', '../1']));
    assert.throws(() => pageTitlesPath([]));
  });

  test('keeps only requested ids with a non-empty title; anything else gives nothing', () => {
    const json = { results: [
      { id: '123', title: 'Refund policy' },
      { id: '999', title: 'Not asked for' },
      { id: '456', title: '  ' },
      { id: 789, title: 'Numeric id' },
      'junk',
    ] };
    assert.deepEqual([...mapPageTitles(200, json, ['123', '456', '789'])], [['123', 'Refund policy']]);
    assert.equal(mapPageTitles(403, json, ['123']).size, 0);
    assert.equal(mapPageTitles(200, { results: 'x' }, ['123']).size, 0);
    assert.equal(mapPageTitles(200, null, ['123']).size, 0);
  });
});
