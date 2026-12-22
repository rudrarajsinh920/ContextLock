import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// `forge lint` rejects any action string over 255 characters (manifest-schema.json, maxLength 255) and then also
// reports a misleading "action required properties are ..." error, because every anyOf branch fails. M9.7 shipped a
// 273-character action description that only `forge lint` caught. These checks read the manifest as text so no YAML
// parser has to become a dependency; they cover the folded (`>`) and plain scalars this manifest uses.
const MAX = 255;
const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** Lines of one module block: from `  <name>:` up to the next two-space-indented key. */
function moduleBlock(name: string): string[] {
  const lines = manifest.split('\n');
  const start = lines.findIndex((l) => l === `  ${name}:`);
  assert.notEqual(start, -1, `module ${name} must exist`);
  const end = lines.findIndex((l, i) => i > start && /^ {2}[\w:-]+:/.test(l));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** Value of every `<key>:` scalar in the block, folded the way YAML folds `>` (lines joined by one space). */
function scalars(block: string[], key: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < block.length; i++) {
    const m = new RegExp(`^( *)${key}:\\s*(.*)$`).exec(block[i]!);
    if (!m) continue;
    const indent = m[1]!.length;
    const parts = m[2] === '>' || m[2] === '' ? [] : [m[2]!];
    for (let j = i + 1; j < block.length; j++) {
      const line = block[j]!;
      if (line.trim() !== '' && line.length - line.trimStart().length <= indent) break;
      if (line.trim() !== '') parts.push(line.trim());
    }
    out.push(parts.join(' '));
  }
  return out;
}

test('the Rovo action strings stay within the 255-character Forge manifest limit', () => {
  const action = moduleBlock('action');
  for (const key of ['name', 'description', 'title']) {
    const values = scalars(action, key);
    assert.ok(values.length > 0 || key === 'title', `action ${key} must exist`);
    for (const v of values) assert.ok(v.length <= MAX, `action ${key} is ${v.length} characters (max ${MAX}): ${v.slice(0, 40)}…`);
  }
});

test('the Rovo agent name and description stay within the 255-character limit (the prompt is not limited by it)', () => {
  const agent = moduleBlock('rovo:agent');
  for (const key of ['name', 'description']) {
    const [v] = scalars(agent, key);
    assert.ok(v && v.length <= MAX, `agent ${key} is ${v?.length} characters (max ${MAX})`);
  }
});

test('the action keeps the properties the Forge schema requires, and stays read-only', () => {
  const action = moduleBlock('action').join('\n');
  for (const key of ['key', 'function', 'description', 'actionVerb']) assert.match(action, new RegExp(`^ {4,6}-? ?${key}:`, 'm'), `action needs ${key}`);
  assert.match(action, /actionVerb: GET$/m);
});

// M12.2 constraints, kept under M13: exactly one global page, resolver-backed, a declared resource, no new scopes, no weakened CSP.
test('the global page is single, resolver-backed, Custom UI, and backed by a declared resource', () => {
  assert.equal((manifest.match(/^ {2}jira:globalPage:/gm) ?? []).length, 1, 'Forge allows one jira:globalPage per app');
  const block = moduleBlock('jira:globalPage');
  assert.ok(!block.some((l) => /render: native/.test(l)), 'Custom UI, not UI Kit');
  assert.ok(block.some((l) => /function: resolver/.test(l)));
  const resource = block.map((l) => /resource: (\S+)/.exec(l)?.[1]).find(Boolean);
  assert.ok(resource && new RegExp(`- key: ${resource}\\n    path: static/graph/build`).test(manifest));
});

test('Home adds no OAuth scope and no content security override', () => {
  const scopes = manifest.slice(manifest.indexOf('  scopes:')).split('\n').filter((l) => /^ {4}- /.test(l)).map((l) => l.replace(/^ {4}- /, '').replace(/\s+#.*$/, ''));
  assert.deepEqual(scopes, ['storage:app', 'read:jira-work', 'read:page:confluence', 'read:confluence-content.summary', 'read:confluence-content.permission']);
  assert.ok(!/^ {2}content:|unsafe-inline|unsafe-eval|egress|external:/m.test(manifest.replace(/#.*$/gm, '')), 'no CSP or egress override');
});

// M13: Home, Dashboard and the graph are one Custom UI app on the single global page. It must be a Custom UI resource (no UI Kit
// render, no Frame), built into static/graph/build, with nothing from the M13.0 measurement spike left in the manifest.
test('the global page is the Custom UI app built into static/graph/build', () => {
  const m = manifest.replace(/#.*$/gm, '');
  assert.match(m, /- key: app\n    path: static\/graph\/build/);
  assert.match(m, /jira:globalPage:\n    - key: contextlock-home\n      resource: app\n      resolver:/);
  assert.ok(!/jira:globalPage:[^]*?render: native[^]*?trigger:/.test(m), 'the global page is not UI Kit');
  assert.ok(!/spike|build-spike|key: graph\b|key: home\b/.test(m), 'no spike, Frame or UI Kit home resource remains');
});
