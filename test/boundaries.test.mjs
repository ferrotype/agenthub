// Module boundaries (docs/refactor-plan-module-boundaries.md): every relative import under server/, cli/, mcp/,
// hooks/ and ui/ has to follow the allowed-edges table below. The violations that exist today are listed by name;
// a refactor step removes an edge and deletes its line here, and nothing may add one. The scan also fails on a
// relative import whose target does not exist (what a moved file leaves behind) and on a relative import the scan
// cannot read, a template literal with an expression in it. Imports built with path.join at run time (the CLI's)
// are outside what a static scan can see; they are few and name the entry points.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
/** Scanned for the rules. */
const RULED = ['server', 'cli', 'mcp', 'hooks', 'ui', 'install.mjs'];
/** Scanned only so that their relative imports resolve: opt-in probes that import the launcher. */
const RESOLVE_ONLY = ['experiments'];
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

/**
 * The relative specifiers a source text imports: `from '…'`, `import '…'`, `import('…')`, `export … from '…'` and
 * `new URL('…', import.meta.url)`, quoted with ', " or `. A template literal with an expression cannot be resolved
 * statically and is returned as `dynamic`.
 */
export function specifiers(text) {
  const out = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew URL\(\s*)(?:(['"])(\.\.?\/[^'"\n]+)\1|`(\.\.?\/[^`\n]+)`)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[2] ?? m[3];
    if (m[3] !== undefined && raw.includes('${')) { out.push({ spec: raw, dynamic: true }); continue; }
    out.push({ spec: raw.replace(/[?#].*$/, ''), dynamic: false });
  }
  return out;
}
const moduleOf = (rel) => MODULES.find(([re]) => re.test(rel))?.[1] || null;
function* sources(dir) {
  if (!fs.existsSync(dir)) return;
  if (fs.statSync(dir).isFile()) { yield dir; return; }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') yield* sources(p); } else if (/\.(mjs|js)$/.test(e.name)) yield p;
  }
}
/** Every relative import edge under `root`: { from, to, fromModule, toModule, ruled }, plus the ones that resolve to nothing or cannot be read. */
export function scan(root = ROOT) {
  const edges = []; const broken = []; const dynamic = [];
  const walk = (dirs, ruled) => {
    for (const file of dirs.flatMap((d) => [...sources(path.join(root, d))])) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (SKIP.some((re) => re.test(rel))) continue;
      for (const s of specifiers(fs.readFileSync(file, 'utf8'))) {
        if (s.dynamic) { dynamic.push(`${rel} -> ${s.spec}`); continue; }
        const target = path.relative(root, path.resolve(path.dirname(file), s.spec)).split(path.sep).join('/');
        if (!fs.existsSync(path.join(root, target))) broken.push(`${rel} -> ${s.spec}`);
        if (ruled) edges.push({ from: rel, to: target, fromModule: moduleOf(rel), toModule: moduleOf(target) });
      }
    }
  };
  walk(RULED, true); walk(RESOLVE_ONLY, false);
  return { edges, broken, dynamic };
}
export function violations(root = ROOT) {
  const { edges, broken, dynamic } = scan(root);
  const bad = [];
  for (const e of edges) {
    if (e.from === COMPOSITION_ROOT) continue;
    if (e.fromModule && e.fromModule === e.toModule) continue;
    if (e.fromModule && e.toModule && (ALLOWED[e.fromModule] || []).includes(e.toModule)) continue;
    bad.push(`${e.from} -> ${e.to}`);
  }
  return { violations: [...new Set(bad)].sort(), broken, dynamic };
}

test('module boundaries: every relative import resolves, and the only edges outside the allowed table are the known ones', () => {
  const { violations: found, broken, dynamic } = violations();
  assert.deepEqual(broken, [], 'relative imports that point at nothing');
  assert.deepEqual(dynamic, [], 'relative imports the scan cannot read (a template literal with an expression)');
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

test('module boundaries: the scan reads every quoting of a specifier, and a forbidden or missing import in a template literal is caught', () => {
  assert.deepEqual(specifiers(`import a from './a.mjs';\nimport "../b.js";\nexport { c } from "./c.mjs";\nconst d = await import('./d.mjs');\nconst e = await import(\`../e.mjs\`);\nconst f = await import(\`./views/\${name}.js\`);\nconst u = new URL('./w.js?v=2', import.meta.url);\nimport g from 'node:fs';\nimport h from '@scope/pkg';`),
    [{ spec: './a.mjs', dynamic: false }, { spec: '../b.js', dynamic: false }, { spec: './c.mjs', dynamic: false }, { spec: './d.mjs', dynamic: false }, { spec: '../e.mjs', dynamic: false }, { spec: './views/${name}.js', dynamic: true }, { spec: './w.js', dynamic: false }]);
  // a repository with one forbidden backtick import, one missing backtick import and one dynamic template import
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-boundaries-'));
  try {
    for (const d of ['server/core', 'server/brain', 'server/transport', 'ui/lib']) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, 'server/brain/summaries.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(root, 'server/transport/launch.mjs'), 'export const y = 1;\n');
    fs.writeFileSync(path.join(root, 'server/core/thing.mjs'), 'const s = await import(`../brain/summaries.mjs`);\nconst gone = await import(`./nowhere.mjs`);\nconst dyn = await import(`../${pick}/x.mjs`);\nimport { y } from "../transport/launch.mjs";\n');
    fs.writeFileSync(path.join(root, 'ui/lib/a.js'), "import './b.js';\n");
    const r = violations(root);
    assert.deepEqual(r.violations, ['server/core/thing.mjs -> server/brain/summaries.mjs'], 'the backtick import across a forbidden edge is a violation; the allowed one is not');
    assert.deepEqual(r.broken, ['server/core/thing.mjs -> ./nowhere.mjs', 'ui/lib/a.js -> ./b.js'], 'missing targets are reported however they are quoted');
    assert.deepEqual(r.dynamic, ['server/core/thing.mjs -> ../${pick}/x.mjs']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
