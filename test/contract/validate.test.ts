// Runtime validation of records read back from storage. A corrupted record must raise a typed
// error, never flow into check() and come out as "current".
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture } from '../../src/anchoring/anchor.ts';
import { InvalidRecordError, parseAnchor, parseAssumption, parseAuditEvent, parseContract } from '../../src/contract/validate.ts';

const anchor = capture('<h1>A</h1><p>x</p>', 'a');
const assumption = {
  id: 'a-1', issueId: '10001', text: 'Refund window is 30 days', status: 'current', lastObservedVersion: 3,
  source: { kind: 'confluence-page', pageId: '123', pageVersion: 3, anchor },
};

describe('parseAnchor', () => {
  test('accepts an anchor produced by capture()', () => {
    assert.deepEqual(parseAnchor(JSON.parse(JSON.stringify(anchor))), anchor);
  });

  test('accepts a legacy anchor without strictHash', () => {
    const { strictHash: _s, ...legacy } = anchor;
    assert.deepEqual(parseAnchor(legacy), legacy);
  });

  for (const [name, bad] of [
    ['a non-object', 'anchor'],
    ['an unknown scope', { ...anchor, scope: 'paragraph' }],
    ['a hash that is not SHA-256 hex', { ...anchor, hash: 'abc' }],
    ['an occurrence of 0', { ...anchor, occurrence: 0 }],
    ['a fractional occurrence', { ...anchor, occurrence: 1.5 }],
    ['an excerpt over the limit', { ...anchor, excerpt: 'x'.repeat(2001) }],
    ['a page anchor with a key', { ...anchor, scope: 'page', key: 'a' }],
    ['a section anchor without a key', { ...anchor, key: '' }],
    ['a bad strictHash', { ...anchor, strictHash: 42 }],
  ] as const) {
    test(`rejects ${name}`, () => {
      assert.throws(() => parseAnchor(bad), InvalidRecordError);
    });
  }
});

describe('parseAssumption', () => {
  test('accepts a valid record', () => {
    assert.equal(parseAssumption(assumption).id, 'a-1');
  });

  test('rejects an unknown status', () => {
    assert.throws(() => parseAssumption({ ...assumption, status: 'fine' }), InvalidRecordError);
  });

  test('rejects a non-numeric page id', () => {
    assert.throws(() => parseAssumption({ ...assumption, source: { ...assumption.source, pageId: '../x' } }), InvalidRecordError);
  });

  test('rejects a corrupted nested anchor and names the path', () => {
    const bad = { ...assumption, source: { ...assumption.source, anchor: { ...anchor, hash: null } } };
    assert.throws(() => parseAssumption(bad), /source\.anchor\.hash/);
  });

  test('rejects needs-revalidation without a pending change', () => {
    assert.throws(() => parseAssumption({ ...assumption, status: 'needs-revalidation' }), InvalidRecordError);
  });
});

describe('parseContract and parseAuditEvent', () => {
  test('accepts a contract with an integer revision', () => {
    assert.equal(parseContract({ issueId: '10001', rev: 2, updatedAt: '2026-12-04T00:00:00.000Z' }).rev, 2);
  });

  test('rejects a string revision (conditions need a typed integer)', () => {
    assert.throws(() => parseContract({ issueId: '10001', rev: '2', updatedAt: 'x' }), InvalidRecordError);
  });

  test('accepts an audit event and rejects an unknown action', () => {
    const ev = { id: '10001:1:0', issueId: '10001', rev: 1, at: 'x', actor: { kind: 'system' }, action: 'change-ignored', assumptionId: 'a-1' };
    assert.equal(parseAuditEvent(ev).action, 'change-ignored');
    assert.throws(() => parseAuditEvent({ ...ev, action: 'edited' }), InvalidRecordError);
  });

  test('rejects a user actor without an account id', () => {
    const ev = { id: '10001:1:0', issueId: '10001', rev: 1, at: 'x', actor: { kind: 'user' }, action: 'revalidated', assumptionId: 'a-1' };
    assert.throws(() => parseAuditEvent(ev), InvalidRecordError);
  });
});
