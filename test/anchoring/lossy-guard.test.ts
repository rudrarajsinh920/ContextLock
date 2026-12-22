// Milestone 3 guard for the known normalization limitations (#5, #6, #7).
// The normalized hash still ignores these differences (the pinned M2 tests keep passing), but
// check() now reports `lossy: true` so the lifecycle can route the result to a human instead of
// silently reporting "unchanged".
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, capturePage, check } from '../../src/anchoring/anchor.ts';
import { capture as captureAt, sections } from '../../src/anchoring/anchor.ts';
import { SCENARIOS, V1 } from '../fixtures/storage-format.ts';

describe('lossy guard: known limitations are no longer silent', () => {
  test('#5 an inline tag split that becomes a space is unchanged but lossy', () => {
    const anchor = capture('<h1>A</h1><p>un<strong>safe</strong></p>', 'a');
    const result = check(anchor, '<h1>A</h1><p>un safe</p>');
    assert.equal(result.status, 'unchanged');
    assert.equal(result.lossy, true);
  });

  test('#6 a code indentation change is unchanged but lossy', () => {
    const page = (indent: string) => `<h1>A</h1><ac:plain-text-body><![CDATA[if x:\n${indent}run()]]></ac:plain-text-body>`;
    const result = check(capture(page('    '), 'a'), page('  '));
    assert.equal(result.status, 'unchanged');
    assert.equal(result.lossy, true);
  });

  test('#7 removing a bare "<" is unchanged but lossy', () => {
    const result = check(capture('<h1>A</h1><p>5 <3 hearts</p>', 'a'), '<h1>A</h1><p>5 3 hearts</p>');
    assert.equal(result.status, 'unchanged');
    assert.equal(result.lossy, true);
  });

  test('a page anchor reports a code indentation change as lossy', () => {
    const page = (indent: string) => `<ac:plain-text-body><![CDATA[if x:\n${indent}run()]]></ac:plain-text-body>`;
    assert.equal(check(capturePage(page('    ')), page('  ')).lossy, true);
  });

  test('an identical page is not lossy', () => {
    const page = '<h1>A</h1><p>un<strong>safe</strong> 5 <3</p><ac:plain-text-body><![CDATA[a\n  b]]></ac:plain-text-body>';
    assert.equal(check(capture(page, 'a'), page).lossy, undefined);
  });

  test('moving a space across an inline tag boundary is not lossy', () => {
    const anchor = capture('<h1>A</h1><p>foo <strong>bar</strong></p>', 'a');
    assert.equal(check(anchor, '<h1>A</h1><p>foo<strong> bar</strong></p>').lossy, undefined);
  });

  test('an anchor stored without a strict hash is compared as before', () => {
    const { strictHash: _ignored, ...legacy } = capture('<h1>A</h1><p>un<strong>safe</strong></p>', 'a');
    assert.equal(check(legacy, '<h1>A</h1><p>un safe</p>').lossy, undefined);
  });
});

describe('lossy guard: realistic editor noise does not trigger it', () => {
  for (const sc of SCENARIOS.filter((s) => s.kind === 'noise')) {
    test(`${sc.id}: ${sc.name}: no unchanged section is lossy`, () => {
      const v2 = sc.mutate(V1);
      for (const s of sections(V1)) {
        const result = check(captureAt(V1, s.key, s.occurrence), v2);
        if (result.status === 'unchanged') assert.equal(result.lossy, undefined, s.key);
      }
      assert.equal(check(capturePage(V1), v2).lossy, undefined, 'page anchor');
    });
  }
});
