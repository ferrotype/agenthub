// Module boundaries (docs/refactor-plan-module-boundaries.md): every relative import under server/, cli/, mcp/,
// hooks/ and ui/ has to follow the allowed-edges table below. The violations that exist today are listed by name;
// a refactor step removes an edge and deletes its line here, and nothing may add one. The test also fails on a
// relative import whose target does not exist, which is what a moved file leaves behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Which module a file belongs to, by its repository path. */
const MODULES = [
  [/^server\/transport\//, 'transport'], [/^server\/integrations\//, 'integrations'], [/^server\/core\//, 'core'], [/^server\/flows\//, 'flows'],
  [/^server\/brain\//, 'brain'], [/^server\/app\//, 'app'], [/^shared\//, 'shared'], [/^ui\//, 'ui'], [/^cli\//, 'cli'], [/^mcp\//, 'mcp'], [/^hooks\//, 'hooks'], [/^install\.mjs$/, 'integrations'],
];
/** What each module may import, besides itself. */
export const ALLOWED = {
  transport: ['shared'],
  integrations: ['shared'],
  core: ['transport', 'integrations', 'shared'],
  flows: ['core', 'integrations', 'shared'],
  brain: ['core', 'shared'],
  app: ['core', 'flows', 'brain', 'shared'],
  ui: ['shared'],
  cli: ['integrations', 'shared'],
  mcp: [],
  hooks: [],
};
/** The composition root wires every module; it is exempt until the plan's last step makes it wiring only. */
const COMPOSITION_ROOT = 'server/core/hub.mjs';
/** Not shipped code: the UI's mock hub imports a server module to mirror its check state. */
const SKIP = [/^ui\/mock\//];
/** Edges that break the table today, one per line; each later step of the plan deletes the lines it fixes. */
export const KNOWN_VIOLATIONS = [
  'server/brain/brain.mjs -> server/transport/transcript.mjs',
  'server/brain/brain.mjs -> ui/lib/constants.js',
  'server/brain/run-titles.mjs -> ui/lib/task.js',
  'server/brain/task-summaries.mjs -> ui/lib/task.js',
  'server/flows/engine.mjs -> server/transport/launch.mjs',
  'server/flows/engine.mjs -> server/brain/run-titles.mjs',
];

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.\.?\/[^'"]+)\1/g;
const moduleOf = (rel) => MODULES.find(([re]) => re.test(rel))?.[1] || null;
function* sources(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') yield* sources(p); } else if (/\.(mjs|js)$/.test(e.name)) yield p;
  }
}
export function edges() {
  const files = [...['server', 'cli', 'mcp', 'hooks', 'ui'].flatMap((d) => [...sources(path.join(ROOT, d))]), path.join(ROOT, 'install.mjs')];
  const out = []; const broken = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (SKIP.some((re) => re.test(rel))) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(SPEC)) {
      const spec = m[2].replace(/[?#].*$/, '');
      const target = path.relative(ROOT, path.resolve(path.dirname(file), spec)).split(path.sep).join('/');
      if (!fs.existsSync(path.join(ROOT, target))) broken.push(`${rel} -> ${spec}`);
      out.push({ from: rel, to: target, fromModule: moduleOf(rel), toModule: moduleOf(target) });
    }
  }
  return { edges: out, broken };
}
export function violations() {
  const { edges: all, broken } = edges();
  const bad = [];
  for (const e of all) {
    if (e.from === COMPOSITION_ROOT) continue;
    if (e.fromModule && e.fromModule === e.toModule) continue;
    if (e.fromModule && e.toModule && (ALLOWED[e.fromModule] || []).includes(e.toModule)) continue;
    bad.push(`${e.from} -> ${e.to}`);
  }
  return { violations: [...new Set(bad)].sort(), broken };
}

test('module boundaries: every relative import resolves, and the only edges outside the allowed table are the known ones', () => {
  const { violations: found, broken } = violations();
  assert.deepEqual(broken, [], 'relative imports that point at nothing');
  const known = [...KNOWN_VIOLATIONS].sort();
  const unexpected = found.filter((v) => !known.includes(v));
  const stale = known.filter((v) => !found.includes(v));
  assert.deepEqual(unexpected, [], `new imports across module boundaries (see docs/refactor-plan-module-boundaries.md, section 2):\n${unexpected.join('\n')}`);
  assert.deepEqual(stale, [], `edges listed as known violations that no longer exist; delete them from KNOWN_VIOLATIONS:\n${stale.join('\n')}`);
});

test('module boundaries: every file under server/ belongs to a module', () => {
  const stray = [...sources(path.join(ROOT, 'server'))].map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((rel) => !moduleOf(rel));
  assert.deepEqual(stray, [], 'files directly under server/ or in an unknown folder');
});
