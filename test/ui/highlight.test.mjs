// Syntax highlighting for review diffs (ui/lib/highlight.js): language detection, escaped and balanced
// output on every line, the per-language token rules, state carried across lines (block comments,
// multi-line strings, markup comments, Markdown fences), the long-line bypass and throughput.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { languageOf, highlightLines, highlight, TOKEN_CLASSES } from '../../ui/lib/highlight.js';

const OPEN = /<span class="(tok-[a-z]+)">/g;
const TAG = /<span class="tok-[a-z]+">|<\/span>/g;
const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#96': '`' };
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|#39|#96);/g, (_, e) => ENTITY[e]);

/** [class, unescaped text] for each span of a line. */
const toks = (h) => [...h.matchAll(/<span class="(tok-[a-z]+)">([^<]*)<\/span>/g)].map((m) => [m[1], unesc(m[2])]);
const has = (h, cls, text) => toks(h).some(([c, t]) => c === cls && t === text);
const classOf = (h, text) => toks(h).filter(([, t]) => t === text).map(([c]) => c);

/** Every line: balanced, never nested, only known classes, all other text escaped, and the text is the input. */
function assertSafe(h, src) {
  const tags = h.match(TAG) || [];
  tags.forEach((t, k) => assert.equal(t === '</span>', k % 2 === 1, `unbalanced or nested spans in ${h}`));
  assert.equal(tags.length % 2, 0, `unclosed span in ${h}`);
  for (const m of h.matchAll(OPEN)) assert.ok(TOKEN_CLASSES.includes(m[1]), `unknown class ${m[1]}`);
  const bare = h.replace(TAG, '');
  assert.doesNotMatch(bare, /[<>"'`]/, `unescaped markup in ${h}`);
  assert.doesNotMatch(bare, /&(?!amp;|lt;|gt;|quot;|#39;|#96;)/, `bare ampersand in ${h}`);
  assert.equal(unesc(bare), src);
}

/** Highlights src (split on \n) and checks every line with assertSafe. */
function hl(src, lang, opts) {
  const lines = Array.isArray(src) ? src : src.split('\n');
  const out = highlightLines(lines, lang, opts);
  assert.equal(out.length, lines.length);
  out.forEach((h, i) => assertSafe(h, lines[i]));
  return out;
}

test('languageOf maps every extension family and the special basenames, and returns null otherwise', () => {
  const cases = {
    js: ['a.js', 'a.mjs', 'a.cjs', 'a.jsx'], ts: ['a.ts', 'a.mts', 'a.cts', 'a.tsx'], json: ['a.json', 'a.jsonc', 'a.json5'],
    css: ['a.css', 'a.scss', 'a.less'], html: ['a.html', 'a.htm', 'a.vue', 'a.svelte'], xml: ['a.xml', 'a.svg', 'a.xsl', 'a.plist'],
    py: ['a.py', 'a.pyi'], go: ['a.go'], rs: ['a.rs'], sh: ['a.sh', 'a.bash', 'a.zsh', 'a.fish'],
    docker: ['Dockerfile', 'app.dockerfile', 'Dockerfile.dev'], make: ['Makefile', 'rules.mk'], md: ['a.md', 'a.markdown'],
    yaml: ['a.yml', 'a.yaml'], toml: ['a.toml'], sql: ['a.sql'],
    c: ['a.c', 'a.h', 'a.cpp', 'a.cc', 'a.cxx', 'a.hpp', 'a.hh', 'a.m', 'a.mm'],
    java: ['A.java', 'a.kt', 'a.kts', 'a.scala', 'a.swift'], rb: ['a.rb', 'a.rake', 'Gemfile'], php: ['a.php'],
    ini: ['a.ini', 'a.cfg', 'a.conf', '.env', '.env.local', '.env.production'],
  };
  for (const [lang, names] of Object.entries(cases)) for (const name of names) assert.equal(languageOf(name), lang, name);
  assert.equal(languageOf('src/ui/App.TSX'), 'ts', 'case-insensitive, with directories');
  assert.equal(languageOf('C:\\repo\\tool.PY'), 'py', 'Windows separators');
  assert.equal(languageOf('docker/Dockerfile'), 'docker');
  assert.equal(languageOf('sub/dir/.env.local'), 'ini');
  for (const name of ['a.xyz', 'README', 'LICENSE', '.gitignore', 'archive.tar.gz', 'dir/', '', null, undefined]) assert.equal(languageOf(name), null, String(name));
});

test('TOKEN_CLASSES lists the ten classes the highlighter emits', () => {
  assert.deepEqual([...TOKEN_CLASSES].sort(), ['tok-attr', 'tok-com', 'tok-fn', 'tok-key', 'tok-kw', 'tok-num', 'tok-pre', 'tok-str', 'tok-tag', 'tok-type']);
  assert.ok(Object.isFrozen(TOKEN_CLASSES));
});

test('markup in source is escaped text inside spans: no <script and no stray </span>', () => {
  const src = 'const s = \'<script>alert("x")</script>\' + "</span>" + `<img onerror=x>`; // </span><b>';
  for (const lang of ['js', 'ts', 'py', 'html', 'md', 'sh', 'json', null]) {
    const [h] = hl([src], lang);
    assert.doesNotMatch(h, /<script|<img|<b>/i, lang);
    assert.equal((h.match(/<span /g) || []).length, (h.match(/<\/span>/g) || []).length, `${lang}: open and close spans`);
  }
  const [js] = hl([src], 'js');
  assert.ok(has(js, 'tok-str', '\'<script>alert("x")</script>\''));
  assert.ok(has(js, 'tok-str', '"</span>"'));
  assert.ok(has(js, 'tok-com', '// </span><b>'));
  assert.match(js, /<span class="tok-str">&quot;&lt;\/span&gt;&quot;<\/span>/);
  const [html] = hl(['<a title="</span><script>">x</a>'], 'html');
  assert.ok(has(html, 'tok-str', '"</span><script>"'));
});

test('JS: keywords, escaped quotes, template literals and block comments across lines, comments, numbers, calls and types', () => {
  const [kw] = hl(['export default async function run() { return await go(); }'], 'js');
  for (const k of ['export', 'default', 'async', 'function', 'return', 'await']) assert.ok(has(kw, 'tok-kw', k), k);
  assert.ok(has(kw, 'tok-fn', 'run') && has(kw, 'tok-fn', 'go'));

  const [s] = hl(['const s = \'it\\\'s\' + "a \\" b";'], 'js');
  assert.deepEqual(toks(s), [['tok-kw', 'const'], ['tok-str', "'it\\'s'"], ['tok-str', '"a \\" b"']]);

  const tpl = hl(['const t = `first ${a}', 'middle ${b} line', 'last`; const z = 1;'], 'js');
  assert.ok(has(tpl[0], 'tok-str', '`first ${a}'));
  assert.equal(tpl[1], '<span class="tok-str">middle ${b} line</span>', 'the middle line is entirely string');
  assert.ok(has(tpl[2], 'tok-str', 'last`') && has(tpl[2], 'tok-kw', 'const') && has(tpl[2], 'tok-num', '1'));

  const com = hl(['let a = 1; /* opens', 'const not = "a keyword";', 'still */ const b = 2;'], 'js');
  assert.ok(has(com[0], 'tok-com', '/* opens') && has(com[0], 'tok-kw', 'let'));
  assert.equal(com[1], '<span class="tok-com">const not = &quot;a keyword&quot;;</span>');
  assert.ok(has(com[2], 'tok-com', 'still */') && has(com[2], 'tok-kw', 'const') && has(com[2], 'tok-num', '2'));

  const [line] = hl(['x = f(1); // it\'s "quoted" `too`'], 'js');
  assert.deepEqual(toks(line), [['tok-fn', 'f'], ['tok-num', '1'], ['tok-com', '// it\'s "quoted" `too`']]);

  const [nums] = hl(['n = [42, 3.14, .5, 0x1F, 0b1010, 1_000_000, 1e5, 2.5e-3, 10n];'], 'js');
  for (const n of ['42', '3.14', '.5', '0x1F', '0b1010', '1_000_000', '1e5', '2.5e-3', '10n']) assert.ok(has(nums, 'tok-num', n), n);
  assert.deepEqual(classOf(nums, 'n'), [], 'a plain identifier gets no span');

  const [types] = hl(['const m = new Map(); if (m instanceof Map) foo(Map.prototype);'], 'js');
  assert.deepEqual(classOf(types, 'Map'), ['tok-type', 'tok-type', 'tok-type']);
  assert.ok(has(types, 'tok-fn', 'foo') && has(types, 'tok-kw', 'new') && has(types, 'tok-kw', 'instanceof'));

  const [member] = hl(['cache.delete(k); obj.default = x.get(1); const set = 1;'], 'js');
  assert.deepEqual(classOf(member, 'delete'), ['tok-fn'], 'a member call is not a keyword');
  assert.deepEqual(classOf(member, 'default'), [], 'a member name is not a keyword');
  assert.deepEqual(classOf(member, 'set'), ['tok-kw'], 'set is a keyword where it stands alone');

  const [shebang, hash] = hl(['#!/usr/bin/env node', 'class A { #x = 1 }'], 'js');
  assert.equal(shebang, '<span class="tok-pre">#!/usr/bin/env node</span>');
  assert.ok(!toks(hash).some(([c]) => c === 'tok-com'), '# is not a comment in JS');
  const [regex] = hl(['const r = /ab+c/g;'], 'js');
  assert.deepEqual(toks(regex), [['tok-kw', 'const']], 'regex literals stay plain');
});

test('TS: interface and the TS keywords, soft keywords as property names, decorators', () => {
  const [h] = hl(['export interface Props<T> extends Base { readonly id: T; type?: string; }'], 'ts');
  for (const k of ['export', 'interface', 'extends', 'readonly']) assert.ok(has(h, 'tok-kw', k), k);
  assert.ok(has(h, 'tok-type', 'Props') && has(h, 'tok-type', 'T') && has(h, 'tok-type', 'Base'));
  assert.deepEqual(classOf(h, 'type'), [], 'a property named type is not a keyword');
  const [alias, deco] = hl(['type Id = keyof typeof x satisfies Y;', '@Component({ selector: "app" })'], 'ts');
  for (const k of ['type', 'keyof', 'typeof', 'satisfies']) assert.ok(has(alias, 'tok-kw', k), k);
  assert.ok(has(deco, 'tok-pre', '@Component') && has(deco, 'tok-str', '"app"'));
});

test('JSON: keys are strings before ":", values are strings, keywords and numbers; comments allowed', () => {
  const out = hl(['{ "name": "a: b", "n": -1.5e3, "ok": true, "none": null, // note', '  "list": ["x"], /* c */ "k" : 0 }'], 'json');
  assert.deepEqual(toks(out[0]), [['tok-key', '"name"'], ['tok-str', '"a: b"'], ['tok-key', '"n"'], ['tok-num', '1.5e3'], ['tok-key', '"ok"'], ['tok-kw', 'true'], ['tok-key', '"none"'], ['tok-kw', 'null'], ['tok-com', '// note']]);
  assert.deepEqual(toks(out[1]), [['tok-key', '"list"'], ['tok-str', '"x"'], ['tok-com', '/* c */'], ['tok-key', '"k"'], ['tok-num', '0']]);
});

test('HTML / XML: tags, attributes, quoted and bare values, comments and tags across lines', () => {
  const out = hl([
    '<!DOCTYPE html>',
    '<div class="card" data-id=7 hidden @click="go()">Text & more</div>',
    '<!-- opens <b>here</b>',
    'class="not an attribute"',
    'closes --> <a href="/x">t</a>',
    '<input',
    '  type="text"',
    '  disabled>after',
  ], 'html');
  assert.ok(has(out[1], 'tok-tag', 'div') && has(out[1], 'tok-attr', 'class') && has(out[1], 'tok-str', '"card"'));
  assert.ok(has(out[1], 'tok-attr', 'data-id') && has(out[1], 'tok-str', '7') && has(out[1], 'tok-attr', 'hidden') && has(out[1], 'tok-attr', '@click'));
  assert.deepEqual(classOf(out[1], 'div'), ['tok-tag', 'tok-tag'], 'opening and closing tag names');
  assert.match(out[1], /Text &amp; more/, 'text outside tags is plain, escaped');
  assert.equal(out[2], '<span class="tok-com">&lt;!-- opens &lt;b&gt;here&lt;/b&gt;</span>');
  assert.equal(out[3], '<span class="tok-com">class=&quot;not an attribute&quot;</span>');
  assert.ok(has(out[4], 'tok-com', 'closes -->') && has(out[4], 'tok-tag', 'a') && has(out[4], 'tok-attr', 'href'));
  assert.ok(has(out[6], 'tok-attr', 'type') && has(out[6], 'tok-str', '"text"'), 'attributes on a continued tag');
  assert.ok(has(out[7], 'tok-attr', 'disabled'));
  assert.deepEqual(classOf(out[7], 'after'), [], 'the tag closed, text after it is plain');
  const xml = hl(['<?xml version="1.0"?>', '<svg:rect xmlns:svg="x" width="10"/>'], 'xml');
  assert.ok(has(xml[0], 'tok-pre', '<?xml version="1.0"?>'));
  assert.ok(has(xml[1], 'tok-tag', 'svg:rect') && has(xml[1], 'tok-attr', 'xmlns:svg'));
});

test('CSS: property names, numbers with units, at-rules, comments; selectors stay plain', () => {
  const out = hl(['.card > a:hover, #main::before {', '  color: red; margin: 12px 1.5em; width: 50%;', '  --gap: .5rem; /* note */', '  background: url("x.png") // scss comment', '}', '@media (max-width: 600px) { .x { padding:0; } }'], 'css');
  assert.deepEqual(toks(out[0]), [], 'a selector line has no spans');
  assert.deepEqual(toks(out[1]), [['tok-key', 'color'], ['tok-key', 'margin'], ['tok-num', '12px'], ['tok-num', '1.5em'], ['tok-key', 'width'], ['tok-num', '50%']]);
  assert.deepEqual(toks(out[2]), [['tok-key', '--gap'], ['tok-num', '.5rem'], ['tok-com', '/* note */']]);
  assert.deepEqual(toks(out[3]), [['tok-key', 'background'], ['tok-fn', 'url'], ['tok-str', '"x.png"'], ['tok-com', '// scss comment']]);
  assert.ok(has(out[5], 'tok-kw', '@media') && has(out[5], 'tok-num', '600px') && has(out[5], 'tok-key', 'padding'));
  const [url] = hl(['  background: url(http://cdn.example.com/a.png);'], 'css');
  assert.ok(!toks(url).some(([c]) => c === 'tok-com'), '// inside url() is not a comment');
});

test('Python: # comments (// is not one), triple-quoted strings across lines, prefixes, decorators, keywords', () => {
  const out = hl([
    '# it\'s a comment // still',
    'x = 7 // 2  # floor division',
    'doc = """first line',
    'middle # not a comment',
    'last""" + f"{x}!"',
    '@app.route("/", methods=["GET"])',
    'def handler(req=None, flag=True):',
    'class Server(Base):',
    "    s = '''one",
    "    two'''",
  ], 'py');
  assert.equal(out[0], '<span class="tok-com"># it&#39;s a comment // still</span>');
  assert.deepEqual(toks(out[1]), [['tok-num', '7'], ['tok-num', '2'], ['tok-com', '# floor division']]);
  assert.ok(has(out[2], 'tok-str', '"""first line'));
  assert.equal(out[3], '<span class="tok-str">middle # not a comment</span>');
  assert.ok(has(out[4], 'tok-str', 'last"""') && has(out[4], 'tok-str', 'f"{x}!"'));
  assert.ok(has(out[5], 'tok-pre', '@app.route') && has(out[5], 'tok-str', '"GET"'));
  assert.deepEqual(toks(out[6]), [['tok-kw', 'def'], ['tok-fn', 'handler'], ['tok-kw', 'None'], ['tok-kw', 'True']]);
  assert.deepEqual(toks(out[7]), [['tok-kw', 'class'], ['tok-type', 'Server'], ['tok-type', 'Base']]);
  assert.ok(has(out[9], 'tok-str', "    two'''"));
});

test('Go, Rust and C: keywords, types, calls, char literals, raw strings, macros, attributes and preprocessor lines', () => {
  const go = hl(['func (s *Server) Handle(w http.ResponseWriter) error {', '\tr := \'x\'; q := `raw', 'still raw` // done', '\tfor _, v := range items { defer close(v) }'], 'go');
  assert.ok(has(go[0], 'tok-kw', 'func') && has(go[0], 'tok-type', 'Server') && has(go[0], 'tok-fn', 'Handle') && has(go[0], 'tok-type', 'ResponseWriter'));
  assert.ok(has(go[1], 'tok-str', "'x'") && has(go[1], 'tok-str', '`raw'));
  assert.ok(has(go[2], 'tok-str', 'still raw`') && has(go[2], 'tok-com', '// done'));
  for (const k of ['for', 'range', 'defer']) assert.ok(has(go[3], 'tok-kw', k), k);

  const rs = hl(['#[derive(Debug, Clone)]', 'pub fn parse<\'a>(s: &\'a str) -> Result<Self, Error> {', '    let mut v: Vec<u8> = Vec::new(); println!("{}", r#"say "hi""#); x.await', '}'], 'rs');
  assert.equal(rs[0], '<span class="tok-pre">#[derive(Debug, Clone)]</span>');
  for (const k of ['pub', 'fn', 'Self']) assert.ok(has(rs[1], 'tok-kw', k), k);
  assert.ok(has(rs[1], 'tok-type', 'Result') && has(rs[1], 'tok-type', 'Error'));
  assert.ok(!toks(rs[1]).some(([c]) => c === 'tok-str'), 'lifetimes are not strings');
  assert.ok(has(rs[2], 'tok-kw', 'let') && has(rs[2], 'tok-kw', 'mut') && has(rs[2], 'tok-type', 'Vec') && has(rs[2], 'tok-fn', 'new'));
  assert.ok(has(rs[2], 'tok-fn', 'println') && has(rs[2], 'tok-str', 'r#"say "hi""#') && has(rs[2], 'tok-kw', 'await'));

  const c = hl(['#include <stdio.h>', '#define MAX(a, b) ((a) > (b) ? (a) : (b))', 'static int main(void) { char c = \'\\n\'; printf("%d\\n", MAX(1, 2)); }', '/* multi', '   line */ unsigned long x = 0xFFul;'], 'c');
  assert.deepEqual(toks(c[0]), [['tok-pre', '#include'], ['tok-str', '<stdio.h>']]);
  assert.ok(has(c[1], 'tok-pre', '#define'));
  for (const k of ['static', 'int', 'void', 'char']) assert.ok(has(c[2], 'tok-kw', k), k);
  assert.ok(has(c[2], 'tok-fn', 'main') && has(c[2], 'tok-fn', 'printf') && has(c[2], 'tok-str', "'\\n'") && has(c[2], 'tok-str', '"%d\\n"'));
  assert.ok(has(c[4], 'tok-com', '   line */') && has(c[4], 'tok-kw', 'unsigned') && has(c[4], 'tok-num', '0xFFul'));
});

test('Java family, Ruby and PHP: keywords, annotations, comments and strings', () => {
  const [java] = hl(['@Override public String toString() { return "x" + Foo.class; } // end'], 'java');
  assert.ok(has(java, 'tok-pre', '@Override') && has(java, 'tok-kw', 'public') && has(java, 'tok-type', 'String') && has(java, 'tok-fn', 'toString'));
  assert.ok(has(java, 'tok-kw', 'class') && has(java, 'tok-com', '// end'));
  const rb = hl(['def greet(name) # say hi', '  puts "Hello #{name}" unless name.nil?', 'end'], 'rb');
  assert.ok(has(rb[0], 'tok-kw', 'def') && has(rb[0], 'tok-fn', 'greet') && has(rb[0], 'tok-com', '# say hi'));
  assert.ok(has(rb[1], 'tok-str', '"Hello #{name}"') && has(rb[1], 'tok-kw', 'unless') && has(rb[2], 'tok-kw', 'end'));
  const [php] = hl(['$user = new User($id); # find', ''], 'php');
  assert.ok(has(php, 'tok-kw', 'new') && has(php, 'tok-type', 'User') && has(php, 'tok-com', '# find'));
});

test('shell: # comments only at a word start, $VAR plain, quoted # is not a comment, keywords', () => {
  const out = hl(['#!/bin/bash', 'echo $HOME # where', 'echo "a # b" \'c # d\' ${#arr[@]} x#y', 'if [ -f "$f" ]; then ./do.sh --if-exists; fi', 'for f in *.txt; do done=1; done'], 'sh');
  assert.equal(out[0], '<span class="tok-pre">#!/bin/bash</span>');
  assert.deepEqual(toks(out[1]), [['tok-com', '# where']]);
  assert.match(out[1], /^echo \$HOME /, '$HOME is plain text');
  assert.deepEqual(toks(out[2]), [['tok-str', '"a # b"'], ['tok-str', "'c # d'"]]);
  assert.deepEqual(toks(out[3]), [['tok-kw', 'if'], ['tok-str', '"$f"'], ['tok-kw', 'then'], ['tok-kw', 'fi']]);
  assert.deepEqual(toks(out[4]), [['tok-kw', 'for'], ['tok-kw', 'in'], ['tok-kw', 'do'], ['tok-num', '1'], ['tok-kw', 'done']]);
});

test('YAML: keys at line start (after "- "), comments, quoted strings, keywords and numbers', () => {
  const out = hl(['name: my-app # the name', '- key: "quoted # not a comment"', '  - nested: true', '  count: 3', 'url: http://x.test/#anchor', 'msg: don\'t stop', '"quoted key": ~', '# just a comment', 'items: [a, b]'], 'yaml');
  assert.deepEqual(toks(out[0]), [['tok-key', 'name'], ['tok-com', '# the name']]);
  assert.deepEqual(toks(out[1]), [['tok-key', 'key'], ['tok-str', '"quoted # not a comment"']]);
  assert.deepEqual(toks(out[2]), [['tok-key', 'nested'], ['tok-kw', 'true']]);
  assert.deepEqual(toks(out[3]), [['tok-key', 'count'], ['tok-num', '3']]);
  assert.deepEqual(toks(out[4]), [['tok-key', 'url']], 'a # inside a URL is not a comment');
  assert.deepEqual(toks(out[5]), [['tok-key', 'msg']], 'an apostrophe inside a word does not open a string');
  assert.deepEqual(toks(out[6]), [['tok-key', '"quoted key"'], ['tok-kw', '~']]);
  assert.equal(out[7], '<span class="tok-com"># just a comment</span>');
});

test('TOML: section headers, keys, basic / literal / triple-quoted strings across lines, numbers and booleans', () => {
  const out = hl(['[server]', '[[bin]] # entry', 'port = 8080', 'name = "agent # hub"', 'path = \'C:\\dir\\\'', 'notes = """', 'line one # still string', '"""', 'site.enabled = true', 'list = [1, 2]', '  [3, 4],'], 'toml');
  assert.equal(out[0], '<span class="tok-kw">[server]</span>');
  assert.deepEqual(toks(out[1]), [['tok-kw', '[[bin]]'], ['tok-com', '# entry']]);
  assert.deepEqual(toks(out[2]), [['tok-key', 'port'], ['tok-num', '8080']]);
  assert.deepEqual(toks(out[3]), [['tok-key', 'name'], ['tok-str', '"agent # hub"']]);
  assert.deepEqual(toks(out[4]), [['tok-key', 'path'], ['tok-str', "'C:\\dir\\'"]], 'literal strings have no escapes');
  assert.equal(out[6], '<span class="tok-str">line one # still string</span>');
  assert.deepEqual(toks(out[7]), [['tok-str', '"""']]);
  assert.deepEqual(toks(out[8]), [['tok-key', 'site.enabled'], ['tok-kw', 'true']]);
  assert.deepEqual(toks(out[10]), [['tok-num', '3'], ['tok-num', '4']], 'an array continuation is not a section');
});

test('Markdown: headings, fenced blocks carry state (# inside is not a heading), inline code', () => {
  const out = hl(['# Title', 'Some `inline code` and ``a ` tick``.', '```js', '# not a heading', 'const x = `y`;', '```', '## After', '#hashtag is text', '~~~', '```', '~~~', '> quote with `code`', '- item'], 'md');
  assert.equal(out[0], '<span class="tok-tag"># Title</span>');
  assert.deepEqual(toks(out[1]), [['tok-str', '`inline code`'], ['tok-str', '``a ` tick``']]);
  assert.equal(out[2], '<span class="tok-str">&#96;&#96;&#96;js</span>');
  assert.equal(out[3], '# not a heading', 'fence content is plain');
  assert.equal(out[4], 'const x = &#96;y&#96;;');
  assert.equal(out[5], '<span class="tok-str">&#96;&#96;&#96;</span>');
  assert.equal(out[6], '<span class="tok-tag">## After</span>');
  assert.equal(out[7], '#hashtag is text');
  assert.equal(out[9], '&#96;&#96;&#96;', 'a ``` line does not close a ~~~ fence');
  assert.deepEqual(toks(out[11]), [['tok-str', '`code`']]);
  assert.equal(out[12], '- item');
});

test('SQL: case-insensitive keywords, -- and block comments, strings, numbers and calls', () => {
  const out = hl(["SELECT id, count(*) FROM users u WHERE u.name = 'O''Brien' -- trailing", 'select * from t limit 10 /* page', 'size */ order by id;'], 'sql');
  assert.deepEqual(toks(out[0]), [['tok-kw', 'SELECT'], ['tok-fn', 'count'], ['tok-kw', 'FROM'], ['tok-kw', 'WHERE'], ['tok-str', "'O'"], ['tok-str', "'Brien'"], ['tok-com', '-- trailing']]);
  assert.deepEqual(toks(out[1]), [['tok-kw', 'select'], ['tok-kw', 'from'], ['tok-kw', 'limit'], ['tok-num', '10'], ['tok-com', '/* page']]);
  assert.deepEqual(toks(out[2]), [['tok-com', 'size */'], ['tok-kw', 'order'], ['tok-kw', 'by']]);
});

test('INI / env, Dockerfile and Makefile line rules', () => {
  const ini = hl(['[core] ; section', 'editor = vim # mine', 'export TOKEN="a#b"', 'URL=http://x.test/#a', '; comment'], 'ini');
  assert.deepEqual(toks(ini[0]), [['tok-kw', '[core]'], ['tok-com', '; section']]);
  assert.deepEqual(toks(ini[1]), [['tok-key', 'editor'], ['tok-com', '# mine']]);
  assert.deepEqual(toks(ini[2]), [['tok-kw', 'export'], ['tok-key', 'TOKEN'], ['tok-str', '"a#b"']]);
  assert.deepEqual(toks(ini[3]), [['tok-key', 'URL']]);
  assert.equal(ini[4], '<span class="tok-com">; comment</span>');

  const docker = hl(['# syntax=docker/dockerfile:1', 'FROM node:22 AS build', 'run echo "hi" \\', '  && make # passed to the shell', 'ONBUILD COPY . /app'], 'docker');
  assert.equal(docker[0], '<span class="tok-com"># syntax=docker/dockerfile:1</span>');
  assert.ok(has(docker[1], 'tok-kw', 'FROM') && has(docker[1], 'tok-num', '22'));
  assert.deepEqual(toks(docker[2]), [['tok-kw', 'run'], ['tok-str', '"hi"']]);
  assert.deepEqual(toks(docker[3]), [], 'a continuation line has no instruction and # mid-line is not a comment');
  assert.deepEqual(toks(docker[4]), [['tok-kw', 'ONBUILD'], ['tok-kw', 'COPY']]);

  const make = hl(['.PHONY: all test', 'all: build # default', '\tgcc -o $(OUT) "main.c"', 'CC := gcc', 'ifeq ($(OS),Linux)'], 'make');
  assert.deepEqual(toks(make[0]), [['tok-key', '.PHONY']]);
  assert.deepEqual(toks(make[1]), [['tok-key', 'all'], ['tok-com', '# default']]);
  assert.deepEqual(toks(make[2]), [['tok-str', '"main.c"']], '$(OUT) stays plain');
  assert.deepEqual(toks(make[3]), [], 'an assignment is not a target');
  assert.deepEqual(toks(make[4]), [['tok-kw', 'ifeq']]);
});

test('a line over maxLineChars is escaped with no spans and leaves a carried block comment open', () => {
  const long = `${'x <b> '.repeat(400)} */ const after = 1;`;
  const out = hl(['/* opens', long, 'still comment */ const y = 2;'], 'js');
  assert.equal(out[1], long.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  assert.deepEqual(toks(out[2]), [['tok-com', 'still comment */'], ['tok-kw', 'const'], ['tok-num', '2']]);
  const small = hl(['const a = 1;', 'const b = 2;'], 'js', { maxLineChars: 5 });
  assert.deepEqual(small, ['const a = 1;', 'const b = 2;']);
  const tpl = hl(['`open', '<'.repeat(30), 'close` + x'], 'js', { maxLineChars: 20 });
  assert.equal(tpl[1], '&lt;'.repeat(30));
  assert.ok(has(tpl[2], 'tok-str', 'close`'), 'the template literal is still open after the long line');
});

test('unknown or missing language: every line escaped, no spans, same length; empty lines are empty', () => {
  const lines = ['<b>bold</b> & "q"', '', 'const x = 1;', "it's `x`"];
  for (const lang of [null, undefined, 'cobol', 'constructor', '__proto__', '']) {
    assert.deepEqual(hl(lines, lang), ['&lt;b&gt;bold&lt;/b&gt; &amp; &quot;q&quot;', '', 'const x = 1;', 'it&#39;s &#96;x&#96;'], String(lang));
  }
  for (const lang of ['js', 'py', 'html', 'md', 'yaml', 'css']) {
    const out = hl(['', '/* a', '', 'b */', ''], lang);
    assert.equal(out[0], '');
    assert.equal(out[2], '');
    assert.equal(out[4], '');
  }
  assert.deepEqual(highlightLines([], 'js'), []);
});

test('highlight() splits on CRLF or LF, highlights and joins with \\n', () => {
  const h = highlight('const a = 1;\r\n/* x\ny */ let b;', 'js');
  const lines = h.split('\n');
  assert.equal(lines.length, 3);
  assert.ok(has(lines[0], 'tok-kw', 'const'));
  assert.equal(lines[1], '<span class="tok-com">/* x</span>');
  assert.ok(has(lines[2], 'tok-com', 'y */') && has(lines[2], 'tok-kw', 'let'));
  assert.equal(highlight('<x>', null), '&lt;x&gt;');
  assert.equal(highlight('', 'js'), '');
});

test('random input in every language stays escaped, balanced and lossless', () => {
  let seed = 12345;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const atoms = ['<', '>', '&', '"', "'", '`', '\\', '/', '*', '#', '-', '--', '//', '/*', '*/', '<!--', '-->', '"""', "'''", '```', '~~~', '${', '}', '{', '[', ']', '(', ')', ':', ';', '=', '@', '!', '$', '.', ',', ' ', '\t', 'if', 'const', 'Foo', 'x', '1', '0x', '2.5e', 'r#"', "'a'", '</span>', '<span class="tok-kw">', '\u00e9', '\ud83d\ude00', '- ', '[a]'];
  const langs = ['js', 'ts', 'json', 'css', 'html', 'xml', 'py', 'go', 'rs', 'sh', 'docker', 'make', 'md', 'yaml', 'toml', 'sql', 'c', 'java', 'rb', 'php', 'ini'];
  for (const lang of langs) {
    const lines = Array.from({ length: 300 }, () => Array.from({ length: rand(24) }, () => atoms[rand(atoms.length)]).join(''));
    hl(lines, lang);
  }
});

test('performance: 20,000 lines of JS highlight in well under the budget', () => {
  const sample = [
    'import { readFile } from "node:fs/promises"; // load the config',
    'export async function load(path, { retries = 3 } = {}) {',
    '  const text = await readFile(path, \'utf8\'); /* may throw */',
    '  return JSON.parse(text).items.map((x) => ({ id: x.id * 2, name: `item ${x.name}` }));',
    '}',
    '/** Block comment with <html> & "quotes"',
    ' * spanning lines */ class Store extends Map { get size() { return 0x10 + 1_000; } }',
  ];
  const lines = Array.from({ length: 20000 }, (_, i) => sample[i % sample.length]);
  highlightLines(lines.slice(0, 500), 'js');
  const t0 = performance.now();
  const out = highlightLines(lines, 'js');
  const ms = performance.now() - t0;
  assert.equal(out.length, 20000);
  assert.ok(has(out[3], 'tok-str', '`item ${x.name}`'));
  assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
});
