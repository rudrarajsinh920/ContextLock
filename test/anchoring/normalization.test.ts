// Normalization policy: what counts as a change.
// Case is meaningful (identifiers, keys, URLs, file names), so section text keeps its case.
// Heading paths stay case-insensitive so a heading recased by an editor keeps its anchor.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, check, sections } from '../../src/anchoring/anchor.ts';

describe('case-sensitive content', () => {
  test('an identifier case change in a code macro is flagged', () => {
    const page = (field: string) => `<h1>API</h1><ac:structured-macro ac:name="code"><ac:plain-text-body>`
      + `<![CDATA[{ "${field}": "string" }]]></ac:plain-text-body></ac:structured-macro>`;
    const anchor = capture(page('orderId'), 'api');
    assert.equal(check(anchor, page('orderID')).status, 'changed');
  });

  test('an all-caps enum value changing case in prose is flagged', () => {
    const anchor = capture('<h1>A</h1><p>Default status is ACTIVE.</p>', 'a');
    assert.equal(check(anchor, '<h1>A</h1><p>Default status is Active.</p>').status, 'changed');
  });

  test('a case change in a link URL is flagged', () => {
    const page = (url: string) => `<h1>A</h1><p><a href="${url}">spec</a></p>`;
    const anchor = capture(page('https://example.test/Refunds'), 'a');
    assert.equal(check(anchor, page('https://example.test/refunds')).status, 'changed');
  });

  test('a case change in an attachment file name is flagged', () => {
    const page = (file: string) => `<h1>A</h1><p><ac:image><ri:attachment ri:filename="${file}" /></ac:image></p>`;
    const anchor = capture(page('Flow.png'), 'a');
    assert.equal(check(anchor, page('flow.png')).status, 'changed');
  });

  test('policy: a prose capitalization edit is flagged (conservative)', () => {
    const anchor = capture('<h1>A</h1><p>Refund via CARD</p>', 'a');
    assert.equal(check(anchor, '<h1>A</h1><p>refund via card</p>').status, 'changed');
  });

  test('a heading recased by an editor keeps its anchor', () => {
    const anchor = capture('<h1>Refund Window</h1><p>30 days</p>', 'refund window');
    assert.equal(check(anchor, '<h1>Refund window</h1><p>30 days</p>').status, 'unchanged');
  });

  test('the stored excerpt keeps the original case', () => {
    const anchor = capture('<h1>A</h1><p>Call POST /v1/refunds with orderId</p>', 'a');
    assert.equal(anchor.excerpt, 'Call POST /v1/refunds with orderId');
  });
});

describe('Unicode compatibility characters', () => {
  test('a superscript changed to a plain digit is flagged (m² vs m2)', () => {
    const anchor = capture('<h1>A</h1><p>Max parcel area 10 m²</p>', 'a');
    assert.equal(check(anchor, '<h1>A</h1><p>Max parcel area 10 m2</p>').status, 'changed');
  });

  test('composed and decomposed accents hash the same', () => {
    const anchor = capture('<h1>A</h1><p>café</p>', 'a');
    assert.equal(check(anchor, '<h1>A</h1><p>café</p>').status, 'unchanged');
  });

  test('a non-breaking space and a normal space hash the same', () => {
    const anchor = capture('<h1>A</h1><p>30&nbsp;days</p>', 'a');
    assert.equal(check(anchor, '<h1>A</h1><p>30 days</p>').status, 'unchanged');
  });
});

describe('heading paths', () => {
  test('section keys are lowercase heading paths', () => {
    assert.deepEqual(sections('<h1>Refunds</h1><h2>EU Rules</h2><p>x</p>').map((s) => s.key), ['refunds', 'refunds > eu rules']);
  });
});
