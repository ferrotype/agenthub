// Module boundaries (docs/refactor-plan-module-boundaries.md): every relative import under server/, cli/, mcp/,
// hooks/ and ui/ has to follow the allowed-edges table below. The violations that exist today are listed by name;
// a refactor step removes an edge and deletes its line here, and nothing may add one. The scan also fails on a
// relative import whose target does not exist (what a moved file leaves behind) and on a relative import the scan
// cannot read, a template literal with an expression in it. An `import(…)` of a value built at run time (the CLI's
// path.join calls) cannot be resolved either: those are listed by name below and nothing may add one unlisted.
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
  [/^server\/hub\.mjs$/, 'core'], // the compatibility entry point: one import of core/hub.mjs, for services that start `node server/hub.mjs`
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
/** `import(<expression>)` calls whose target the scan cannot know, by file and expression; two uses of one expression in a file share a line. */
export const KNOWN_DYNAMIC_IMPORTS = [
  "cli/agenthub.mjs -> import(path.join(ROOT, 'server', 'core', 'hub.mjs'))",
  "cli/agenthub.mjs -> import(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'))",
  "cli/agenthub.mjs -> import(path.join(ROOT, 'cli', 'mcp-install.mjs'))",
  "cli/agenthub.mjs -> import(path.join(ROOT, 'cli', 'artifact.mjs'))",
  "cli/artifact.mjs -> import(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'))",
  "cli/mcp-install.mjs -> import(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'))",
  'server/brain/llm.mjs -> import(entry.module)',
];

/**
 * The relative specifiers a source text imports: `from '…'`, `import '…'`, `import('…')`, `export … from '…'` and
 * `new URL('…', import.meta.url)`, quoted with ', " or `. A template literal with an expression cannot be resolved
 * statically and is returned as `dynamic`. An `import(` whose argument is not a string literal is returned as
 * `nonLiteral` with the argument's text (whitespace collapsed).
 */
export function specifiers(text) {
  const out = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew URL\(\s*)(?:(['"])(\.\.?\/[^'"\n]+)\1|`(\.\.?\/[^`\n]+)`)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[2] ?? m[3];
    if (m[3] !== undefined && raw.includes('${')) { out.push({ spec: raw, dynamic: true }); continue; }
    out.push({ spec: raw.replace(/[?#].*$/, ''), dynamic: false });
  }
  for (const m of text.matchAll(/\bimport\s*\(\s*(?!['"`])/g)) {
    // Not the word in a comment: a line that is a comment, or whose comment starts before the match.
    const lineStart = text.lastIndexOf('\n', m.index) + 1; const before = text.slice(lineStart, m.index);
    if (/^\s*(\/\/|\*|\/\*)/.test(before) || before.includes('//')) continue;
    let depth = 1; let i = m.index + m[0].length; const start = i;
    while (i < text.length && depth > 0) { if (text[i] === '(') depth += 1; else if (text[i] === ')') depth -= 1; i += 1; }
    out.push({ expression: text.slice(start, i - 1).replace(/\s+/g, ' ').trim(), nonLiteral: true });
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
  const edges = []; const broken = []; const dynamic = []; const nonLiteral = [];
  const walk = (dirs, ruled) => {
    for (const file of dirs.flatMap((d) => [...sources(path.join(root, d))])) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (SKIP.some((re) => re.test(rel))) continue;
      for (const s of specifiers(fs.readFileSync(file, 'utf8'))) {
        if (s.nonLiteral) { if (ruled) nonLiteral.push(`${rel} -> import(${s.expression})`); continue; }
        if (s.dynamic) { dynamic.push(`${rel} -> ${s.spec}`); continue; }
        const target = path.relative(root, path.resolve(path.dirname(file), s.spec)).split(path.sep).join('/');
        if (!fs.existsSync(path.join(root, target))) broken.push(`${rel} -> ${s.spec}`);
        if (ruled) edges.push({ from: rel, to: target, fromModule: moduleOf(rel), toModule: moduleOf(target) });
      }
    }
  };
  walk(RULED, true); walk(RESOLVE_ONLY, false);
  return { edges, broken, dynamic, nonLiteral: [...new Set(nonLiteral)].sort() };
}
export function violations(root = ROOT) {
  const { edges, broken, dynamic, nonLiteral } = scan(root);
  const bad = [];
  for (const e of edges) {
    if (e.from === COMPOSITION_ROOT) continue;
    if (e.fromModule && e.fromModule === e.toModule) continue;
    if (e.fromModule && e.toModule && (ALLOWED[e.fromModule] || []).includes(e.toModule)) continue;
    bad.push(`${e.from} -> ${e.to}`);
  }
  return { violations: [...new Set(bad)].sort(), broken, dynamic, nonLiteral };
}

test('module boundaries: every relative import resolves, and the only edges outside the allowed table are the known ones', () => {
  const { violations: found, broken, dynamic, nonLiteral } = violations();
  assert.deepEqual(broken, [], 'relative imports that point at nothing');
  assert.deepEqual(dynamic, [], 'relative imports the scan cannot read (a template literal with an expression)');
  const knownDynamic = [...KNOWN_DYNAMIC_IMPORTS].sort();
  assert.deepEqual(nonLiteral.filter((v) => !knownDynamic.includes(v)), [], 'new import() calls of a value built at run time; the scan cannot check them, so each is listed in KNOWN_DYNAMIC_IMPORTS by name');
  assert.deepEqual(knownDynamic.filter((v) => !nonLiteral.includes(v)), [], 'import() calls listed in KNOWN_DYNAMIC_IMPORTS that no longer exist; delete them');
  const known = [...KNOWN_VIOLATIONS].sort();
  const unexpected = found.filter((v) => !known.includes(v));
  const stale = known.filter((v) => !found.includes(v));
  assert.deepEqual(unexpected, [], `new imports across module boundaries (see docs/refactor-plan-module-boundaries.md, section 2):\n${unexpected.join('\n')}`);
  assert.deepEqual(stale, [], `edges listed as known violations that no longer exist; delete them from KNOWN_VIOLATIONS:\n${stale.join('\n')}`);
});

test('module boundaries: the compatibility entry point server/hub.mjs only imports core/hub.mjs', () => {
  const text = fs.readFileSync(path.join(ROOT, 'server', 'hub.mjs'), 'utf8');
  assert.deepEqual(specifiers(text), [{ spec: './core/hub.mjs', dynamic: false }]);
  assert.equal(text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).length, 1, 'one import statement and comments, nothing else');
});

test('module boundaries: every file under server/ belongs to a module', () => {
  const stray = [...sources(path.join(ROOT, 'server'))].map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((rel) => !moduleOf(rel));
  assert.deepEqual(stray, [], 'files directly under server/ or in an unknown folder');
});

test('module boundaries: the scan reads every quoting of a specifier, and a forbidden or missing import in a template literal is caught', () => {
  assert.deepEqual(specifiers(`import a from './a.mjs';\nimport "../b.js";\nexport { c } from "./c.mjs";\nconst d = await import('./d.mjs');\nconst e = await import(\`../e.mjs\`);\nconst f = await import(\`./views/\${name}.js\`);\nconst u = new URL('./w.js?v=2', import.meta.url);\nimport g from 'node:fs';\nimport h from '@scope/pkg';\nconst k = await import(path.join(ROOT,  'x', fn('y')));\n// a comment that mentions an import (e.g. of a plugin) is not one\n/**\n * neither is import(x) in a doc comment\n */\nconst l = 1; // nor import(y) after code`),
    [{ spec: './a.mjs', dynamic: false }, { spec: '../b.js', dynamic: false }, { spec: './c.mjs', dynamic: false }, { spec: './d.mjs', dynamic: false }, { spec: '../e.mjs', dynamic: false }, { spec: './views/${name}.js', dynamic: true }, { spec: './w.js', dynamic: false }, { expression: "path.join(ROOT, 'x', fn('y'))", nonLiteral: true }]);
  // a repository with one forbidden backtick import, one missing backtick import and one dynamic template import
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-boundaries-'));
  try {
    for (const d of ['server/core', 'server/brain', 'server/transport', 'ui/lib']) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, 'server/brain/summaries.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(root, 'server/transport/launch.mjs'), 'export const y = 1;\n');
    fs.writeFileSync(path.join(root, 'server/core/thing.mjs'), 'const s = await import(`../brain/summaries.mjs`);\nconst gone = await import(`./nowhere.mjs`);\nconst dyn = await import(`../${pick}/x.mjs`);\nimport { y } from "../transport/launch.mjs";\nconst built = await import(path.join(here, "z.mjs"));\n');
    fs.writeFileSync(path.join(root, 'ui/lib/a.js'), "import './b.js';\n");
    const r = violations(root);
    assert.deepEqual(r.violations, ['server/core/thing.mjs -> server/brain/summaries.mjs'], 'the backtick import across a forbidden edge is a violation; the allowed one is not');
    assert.deepEqual(r.broken, ['server/core/thing.mjs -> ./nowhere.mjs', 'ui/lib/a.js -> ./b.js'], 'missing targets are reported however they are quoted');
    assert.deepEqual(r.dynamic, ['server/core/thing.mjs -> ../${pick}/x.mjs']);
    assert.deepEqual(r.nonLiteral, ['server/core/thing.mjs -> import(path.join(here, "z.mjs"))'], 'an import() of a built value is listed by its expression');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
