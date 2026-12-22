// Regression tests for the TypeScript review of the anchoring engine (Milestone 2 closeout).
// Fixed findings must stay fixed. Deferred findings are pinned under "known limitations" so a
// later fix is a visible, deliberate change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, capturePage, check, sections } from '../../src/anchoring/anchor.ts';

const textOf = (body: string, key: string) => sections(body).find((s) => s.key === key)?.text;

describe('review findings: fixed', () => {
  test('#1 a status macro inside a heading still counts as content', () => {
    const page = (status: string) => `<h1>Plan</h1><h2>Status <ac:structured-macro ac:name="status">`
      + `<ac:parameter ac:name="title">${status}</ac:parameter></ac:structured-macro></h2><p>Body</p>`;
    assert.equal(check(capture(page('OPEN'), 'plan'), page('DONE')).status, 'changed');
    assert.equal(check(capturePage(page('OPEN')), page('DONE')).status, 'changed');
  });

  test('#1 a macro inside a heading is not part of the heading key', () => {
    const page = '<h2>Status <ac:structured-macro ac:name="status"><ac:parameter ac:name="title">OPEN</ac:parameter>'
      + '</ac:structured-macro></h2><p>Body</p>';
    assert.deepEqual(sections(page).map((s) => s.key), ['status']);
  });

  test('#2 an unclosed placeholder does not hide the content after it', () => {
    const page = (word: string) => `<h2>A</h2><ac:placeholder>hint<p>Real ${word}</p>`;
    assert.equal(check(capture(page('one'), 'a'), page('two')).status, 'changed');
  });

  test('#2 an unclosed placeholder inside an unclosed heading does not hide the body', () => {
    const page = (word: string) => `<h2>T<ac:placeholder>hint<p>Body ${word}</p></h2>`;
    assert.equal(check(capturePage(page('one')), page('two')).status, 'changed');
  });

  test('#2 an ADF fallback copy is still skipped although it contains block elements', () => {
    const page = (fallback: string) => `<h1>A</h1><p>x</p><ac:adf-fallback><div><p>${fallback}</p></div></ac:adf-fallback>`;
    assert.equal(check(capture(page('v1'), 'a'), page('v2')).status, 'unchanged');
  });

  test('#3 a heading named like an Object prototype key is anchored normally', () => {
    const page = '<h2>Constructor</h2><p>x</p><h2>toString</h2><p>y</p>';
    assert.deepEqual(sections(page).map((s) => s.occurrence), [1, 1]);
    assert.equal(check(capture(page, 'constructor'), page).status, 'unchanged');
  });

  test('#3 an entity named like an Object prototype key is kept literally', () => {
    assert.equal(textOf('<h1>A</h1><p>a &constructor; b</p>', 'a'), 'a &constructor; b');
  });

  test('#4 a case change in a child heading changes the parent section', () => {
    const page = (h: string) => `<h1>A</h1><p>intro</p><h2>${h}</h2><p>x</p>`;
    assert.equal(check(capture(page('Do NOT refund'), 'a'), page('Do not refund')).status, 'changed');
  });

  test('#9 entities are decoded once: &#38;lt; is not the same as &lt;', () => {
    assert.equal(textOf('<h1>A</h1><p>&#38;lt;</p>', 'a'), '&lt;');
  });

  test('#8 20,000 unclosed inline tags are processed in under 1 second', () => {
    const body = '<h2>A</h2>' + '<span>x'.repeat(20000);
    const started = performance.now();
    sections(body);
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
  });
});

describe('review findings: follow-up', () => {
  test('#8 20,000 stacked unclosed block elements are processed in under 1 second', () => {
    const body = '<h1>A</h1>' + '<div><p>x'.repeat(20000);
    const started = performance.now();
    sections(body);
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
  });
});

describe('review findings: known limitations (current behavior pinned)', () => {
  test('#5 an inline tag splitting a word reads the same as a space', () => {
    assert.equal(textOf('<h1>A</h1><p>un<strong>safe</strong></p>', 'a'), textOf('<h1>A</h1><p>un safe</p>', 'a'));
  });

  test('#6 whitespace inside a code macro is collapsed', () => {
    const page = (indent: string) => `<h1>A</h1><ac:plain-text-body><![CDATA[if x:\n${indent}run()]]></ac:plain-text-body>`;
    assert.equal(check(capture(page('    '), 'a'), page('  ')).status, 'unchanged');
  });

  test('#7 a bare "<" in text is dropped', () => {
    assert.equal(textOf('<h1>A</h1><p>5 <3 hearts</p>', 'a'), '5 3 hearts');
  });
});
