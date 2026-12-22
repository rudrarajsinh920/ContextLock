// The 12 original synthetic checks from the first Spike 4 prototype.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, check } from '../../src/anchoring/anchor.ts';

const PAGE = `<h1>Refunds</h1><p>Refund window is 30 days.</p><h2>Exceptions</h2><p>Gift cards are final.</p>
<h1>Shipping</h1><p>Ships in 2 days.</p><h1>Notes</h1><p>A</p><h1>Notes</h1><p>B</p>`;

describe('synthetic anchoring checks', () => {
  test('an edit in another section leaves the anchor unchanged', () => {
    const anchor = capture(PAGE, 'refunds');
    assert.equal(check(anchor, PAGE.replace('2 days', '3 days')).status, 'unchanged');
  });

  test('formatting and whitespace edits leave the anchor unchanged', () => {
    const anchor = capture(PAGE, 'refunds');
    const edited = PAGE.replace('Refund window is 30 days.', 'Refund  window is <strong>30</strong> days.');
    assert.equal(check(anchor, edited).status, 'unchanged');
  });

  test('a real text edit marks the anchor changed', () => {
    const anchor = capture(PAGE, 'refunds');
    assert.equal(check(anchor, PAGE.replace('30 days', '14 days')).status, 'changed');
  });

  test('a child-section edit also changes the parent section', () => {
    const anchor = capture(PAGE, 'refunds');
    assert.equal(check(anchor, PAGE.replace('final', 'refundable')).status, 'changed');
  });

  test('a child-section edit changes the child section', () => {
    const anchor = capture(PAGE, 'refunds > exceptions');
    assert.equal(check(anchor, PAGE.replace('final', 'refundable')).status, 'changed');
  });

  test('duplicate headings: editing the other occurrence leaves the anchor unchanged', () => {
    const anchor = capture(PAGE, 'notes', 2);
    assert.equal(check(anchor, PAGE.replace('<p>A</p>', '<p>A2</p>')).status, 'unchanged');
  });

  test('duplicate headings: editing the anchored occurrence marks it changed', () => {
    const anchor = capture(PAGE, 'notes', 2);
    assert.equal(check(anchor, PAGE.replace('<p>B</p>', '<p>B2</p>')).status, 'changed');
  });

  test('a duplicate heading inserted earlier relocates the anchor by content', () => {
    const anchor = capture(PAGE, 'notes', 2);
    const edited = PAGE.replace('<h1>Notes</h1><p>A</p>', '<h1>Notes</h1><p>Z</p><h1>Notes</h1><p>A</p>');
    assert.equal(check(anchor, edited).status, 'relocated');
  });

  test('a renamed parent heading relocates the child anchor', () => {
    const anchor = capture(PAGE, 'refunds > exceptions');
    assert.equal(check(anchor, PAGE.replace('<h1>Refunds</h1>', '<h1>Refund policy</h1>')).status, 'relocated');
  });

  test('renamed and edited section is anchor-lost with a suggested match', () => {
    const anchor = capture(PAGE, 'refunds');
    const edited = PAGE.replace('<h1>Refunds</h1><p>Refund window is 30 days.</p>',
      '<h1>Refund policy</h1><p>Refund window is 30 calendar days.</p>');
    const result = check(anchor, edited);
    assert.equal(result.status, 'anchor-lost');
    assert.equal(result.suggestion, true);
  });

  test('a deleted section is anchor-lost', () => {
    const anchor = capture(PAGE, 'shipping');
    assert.equal(check(anchor, PAGE.replace(/<h1>Shipping<\/h1><p>Ships in 2 days.<\/p>/, '')).status, 'anchor-lost');
  });

  test('identical content in two sections is ambiguous, never auto-resolved', () => {
    const page = '<h1>X</h1><p>same</p><h1>Y</h1><p>same</p>';
    const anchor = capture(page, 'x');
    assert.equal(check(anchor, page.replace('<h1>X</h1>', '<h1>X2</h1>')).status, 'ambiguous');
  });
});
