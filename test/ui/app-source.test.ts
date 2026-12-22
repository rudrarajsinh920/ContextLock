// M13 guards on the Custom UI app source (static/graph/src): what must not ship, and the one wording rule for server refusals.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { graphError } from '../../src/ui/graph-model.ts';

const src = (f: string) => readFileSync(new URL(`../../static/graph/src/${f}`, import.meta.url), 'utf8');

test('demo data is reached only by a dynamic import behind the demo mode check', () => {
  const api = src('api.ts');
  assert.ok(!/^import .*['"]\.\/demo['"]/m.test(api), 'no static import of demo data');
  assert.equal((api.match(/import\('\.\/demo'\)/g) ?? []).length, 4);
  for (const f of ['Shell.tsx', 'parts.tsx', 'pages/Home.tsx', 'pages/Dashboard.tsx', 'pages/GraphPage.tsx', 'nodes.tsx', 'Inspector.tsx', 'Blast.tsx', 'Canvas.tsx']) assert.ok(!/['"](\.\.?\/)+demo['"]/.test(src(f)), `${f} does not import demo data`);
  assert.equal((api.match(/MODE === 'demo'|const demo = import\.meta\.env\.MODE === 'demo'/g) ?? []).length >= 1, true);
});

test('the app has no ContextLock heading of its own and no Frame channel', () => {
  for (const f of ['Shell.tsx', 'pages/Home.tsx', 'pages/Dashboard.tsx', 'pages/GraphPage.tsx']) {
    assert.ok(!/<h1[^>]*>\s*ContextLock\s*</.test(src(f)), `${f} repeats the app name as a heading`);
    assert.ok(!/FRAME_REQUEST|FRAME_RESPONSE|events\.(emit|on)/.test(src(f)), `${f} uses no Frame event channel`);
  }
  assert.ok(!/FRAME_REQUEST|viaPage/.test(src('api.ts')));
});

test('a server refusal of a key the page already checked is never blamed on the key', () => {
  assert.match(graphError('bad-request').title, /issue key/);
  const e = graphError('request-rejected');
  assert.doesNotMatch(`${e.title} ${e.text}`, /issue key/i);
});

test('the app reads only through resolvers and writes nothing', () => {
  const api = src('api.ts');
  const calls = [...api.matchAll(/call<.*>\('(\w+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(calls, ['getBlastRadius', 'getDashboard', 'getGraph', 'getHome']);
});

test('Home empty state describes source freshness and recorded review status, not correctness', () => {
  const home = src('pages/Home.tsx');
  assert.doesNotMatch(home, /valid and current/);
  assert.match(home, /does not say the (work|implementation) is correct/);
});
