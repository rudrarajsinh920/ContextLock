// Storage-format structures the engine has no special rules for. Contract: be conservative.
// Unknown content still counts (flag for a human), known editor noise never does.
// "Known limitation" tests pin current behavior on purpose so a change is a visible decision.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, capturePage, check, sections } from '../../src/anchoring/anchor.ts';

describe('unsupported structures: conservative behavior', () => {
  const vendorMacro = (region: string, id: string) =>
    `<h1>A</h1><p>Intro</p><ac:structured-macro ac:name="com.vendor.pricing-table" ac:schema-version="1" ac:macro-id="${id}">`
    + `<ac:parameter ac:name="region">${region}</ac:parameter></ac:structured-macro>`;

  test('a third-party macro parameter change is flagged', () => {
    const anchor = capture(vendorMacro('EU', 'm-1'), 'a');
    assert.equal(check(anchor, vendorMacro('US', 'm-1')).status, 'changed');
  });

  test('a third-party macro id regeneration is not flagged', () => {
    const anchor = capture(vendorMacro('EU', 'm-1'), 'a');
    assert.equal(check(anchor, vendorMacro('EU', 'm-2')).status, 'unchanged');
  });

  test('swapping an emoticon (tick to cross) is flagged', () => {
    const page = (name: string, short: string) =>
      `<h1>A</h1><p>EU supported: <ac:emoticon ac:name="${name}" ac:emoji-shortname="${short}" /></p>`;
    const anchor = capture(page('tick', ':check_mark:'), 'a');
    assert.equal(check(anchor, page('cross', ':cross_mark:')).status, 'changed');
  });
});

describe('pages without headings: page-level fallback', () => {
  const page = '<p>Refund window is 30&nbsp;days.</p><ac:task-list><ac:task><ac:task-id>1</ac:task-id>'
    + '<ac:task-uuid>u-1</ac:task-uuid><ac:task-status>incomplete</ac:task-status><ac:task-body>Sign off</ac:task-body></ac:task></ac:task-list>';

  test('a page with no headings has no sections', () => {
    assert.deepEqual(sections(page), []);
  });

  test('a page anchor detects a text change', () => {
    const anchor = capturePage(page);
    assert.equal(check(anchor, page.replace('30', '14')).status, 'changed');
  });

  test('a page anchor ignores editor noise', () => {
    const anchor = capturePage(page);
    assert.equal(check(anchor, page.replace('u-1', 'u-9').replace('30&nbsp;days', '30 days')).status, 'unchanged');
  });

  test('a page anchor is never relocated or ambiguous', () => {
    const anchor = capturePage(page);
    const withHeadings = `<h1>X</h1>${page}<h1>Y</h1><p>other</p>`;
    assert.equal(check(anchor, withHeadings).status, 'changed');
  });
});

describe('table cells', () => {
  const page = '<h1>Top</h1><p>intro</p><table><tbody><tr><td><h3>In cell</h3><p>a</p></td><td><p>b</p></td></tr></tbody></table>'
    + '<p>after table</p><h2>Next</h2><p>c</p>';

  test('a heading inside a table cell ends at the end of its cell', () => {
    assert.equal(sections(page).find((s) => s.key === 'top > in cell')?.text, 'a');
  });

  test('content after the table belongs to the section that contains the table', () => {
    assert.equal(sections(page).find((s) => s.key === 'top')?.text, 'intro In cell a b after table Next c');
  });

  test('a heading after the table is not nested under the cell heading', () => {
    assert.deepEqual(sections(page).map((s) => s.key), ['top', 'top > in cell', 'top > next']);
  });

  test('an unclosed cell does not leak nesting into later sections', () => {
    const broken = '<h1>Top</h1><p>t</p><table><tbody><tr><td><h3>Cell</h3><p>a</p></tr></tbody></table>'
      + '<h1>Next</h1><p>n</p>';
    const result = sections(broken);
    assert.deepEqual(result.map((s) => s.key), ['top', 'top > cell', 'next']);
    assert.equal(result.find((s) => s.key === 'top')?.text, 't Cell a');
  });
});

describe('known limitations (current behavior pinned)', () => {
  test('legacy info macro converted to a new-editor panel is flagged once', () => {
    const legacy = '<h1>A</h1><ac:structured-macro ac:name="info" ac:schema-version="1"><ac:rich-text-body><p>Rule X</p>'
      + '</ac:rich-text-body></ac:structured-macro>';
    const converted = '<h1>A</h1><ac:adf-extension><ac:adf-node type="panel"><ac:adf-attribute key="panel-type">info'
      + '</ac:adf-attribute><ac:adf-content><p>Rule X</p></ac:adf-content></ac:adf-node></ac:adf-extension>';
    const anchor = capture(legacy, 'a');
    assert.equal(check(anchor, converted).status, 'changed');
  });
});

describe('performance', () => {
  test('a ~1 MB page with 2,000 sections is processed in under 2 seconds', () => {
    const body = Array.from({ length: 2000 }, (_, i) =>
      `<h2>Section ${i}</h2><p>${'Refund rule text with some words. '.repeat(14)}</p>`).join('');
    assert.ok(body.length > 900_000, `body is ${body.length} chars`);
    const started = performance.now();
    const anchor = capture(body, 'section 1999');
    check(anchor, body.replace('Section 5<', 'Section 5b<'));
    assert.ok(performance.now() - started < 2000);
  });

  test('one top-level heading over 5,000 children stays under 2 seconds', () => {
    const body = '<h1>Root</h1>' + Array.from({ length: 5000 }, (_, i) => `<h2>C${i}</h2><p>text ${i}</p>`).join('');
    const started = performance.now();
    assert.equal(sections(body).length, 5001);
    assert.ok(performance.now() - started < 2000);
  });
});
