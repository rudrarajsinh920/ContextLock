// Malformed or truncated storage format. Contract: never throw on a string body, never leak
// markup into hashed text, and never hide a real text change because the markup is broken.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, check, sections } from '../../src/anchoring/anchor.ts';

const textOf = (body: string, key: string) => sections(body).find((s) => s.key === key)?.text;

describe('malformed input', () => {
  test('rejects a non-string body with a TypeError', () => {
    assert.throws(() => sections(undefined as unknown as string), TypeError);
    assert.throws(() => sections(null as unknown as string), TypeError);
  });

  test('an empty body has no sections', () => {
    assert.deepEqual(sections(''), []);
  });

  test('an anchor checked against an empty body is anchor-lost', () => {
    const anchor = capture('<h1>A</h1><p>text</p>', 'a');
    assert.equal(check(anchor, '').status, 'anchor-lost');
  });

  test('an unclosed paragraph keeps its text and detects edits', () => {
    const page = '<h1>A</h1><p>refund in 30 days';
    const anchor = capture(page, 'a');
    assert.equal(textOf(page, 'a'), 'refund in 30 days');
    assert.equal(check(anchor, page.replace('30', '14')).status, 'changed');
  });

  test('a stray closing tag is ignored', () => {
    const clean = '<h1>A</h1><p>text</p>';
    const page = '<h1>A</h1></div><p>text</p></span>';
    assert.deepEqual(sections(page).map((s) => s.hash), sections(clean).map((s) => s.hash));
  });

  test('mis-nested inline tags keep their text', () => {
    assert.equal(textOf('<h1>A</h1><p><strong>bold</p></strong><p>after</p>', 'a'), 'bold after');
  });

  test('an unclosed heading is closed by the next block element', () => {
    const page = '<h2>Title<p>Body text</p><h2>Next</h2><p>other</p>';
    assert.deepEqual(sections(page).map((s) => s.key), ['title', 'next']);
    assert.equal(textOf(page, 'title'), 'Body text');
  });

  test('an out-of-range numeric entity does not throw and is kept literally', () => {
    const page = '<h1>A</h1><p>x &#99999999; y &#x110000; z</p>';
    assert.equal(textOf(page, 'a'), 'x &#99999999; y &#x110000; z');
  });

  test('an unknown named entity is kept literally', () => {
    assert.equal(textOf('<h1>A</h1><p>a &bogus; b</p>', 'a'), 'a &bogus; b');
  });

  test('single-quoted attributes are parsed, not leaked as text', () => {
    const page = "<h1>A</h1><p>See <ac:link><ri:page ri:content-title='Checkout' /></ac:link> now</p>";
    const text = textOf(page, 'a') ?? '';
    assert.ok(!text.includes('<') && !text.includes('ri:page '), `markup leaked: ${text}`);
    const anchor = capture(page, 'a');
    assert.equal(check(anchor, page.replace("'Checkout'", "'Billing'")).status, 'changed');
  });

  test('an unterminated CDATA block still detects edits to its content', () => {
    const page = '<h1>A</h1><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[maxAmount: 500';
    const anchor = capture(page, 'a');
    assert.equal(check(anchor, page.replace('500', '1000')).status, 'changed');
  });

  test('HTML comments are not content', () => {
    const page = '<h1>A</h1><p>text</p><!-- reviewer note: v1 -->';
    const anchor = capture(page, 'a');
    assert.equal(check(anchor, page.replace('v1', 'v2')).status, 'unchanged');
  });

  test('CRLF and LF line endings hash the same', () => {
    const lf = '<h1>A</h1>\n<p>line one\nline two</p>';
    const anchor = capture(lf, 'a');
    assert.equal(check(anchor, lf.replaceAll('\n', '\r\n')).status, 'unchanged');
  });
});
