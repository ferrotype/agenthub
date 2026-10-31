// Unit tests for the review view's diff model (ui/lib/patch.js): parsing Git's unified diffs into files, hunks and
// numbered lines, and the split / unified rows, unchanged gaps and hunk anchoring built on them. Fixtures are Git's
// own output (git diff --cached -M) except where a case is noted as hand-made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePatch, pairRows, unifiedRows, whitespaceOnly, gaps, hunkAt, nearestHunk, fileCounts } from '../../ui/lib/patch.js';

const NL = '\\ No newline at end of file';
const text = (...lines) => `${lines.join('\n')}\n`;
const one = (...lines) => {
  const { files } = parsePatch(text(...lines));
  assert.equal(files.length, 1);
  return files[0];
};
const L = (kind, t, oldNo, newNo, noNewline = false) => ({ kind, text: t, oldNo, newNo, noNewline });
const nums = (h) => h.lines.map((l) => [l.kind[0], l.oldNo, l.newNo]);

const MOD = [
  'diff --git a/mod.txt b/mod.txt',
  'index e8823e1..7bbfe89 100644',
  '--- a/mod.txt',
  '+++ b/mod.txt',
  '@@ -1,6 +1,7 @@',
  ' 1',
  '-2',
  '+2 changed',
  ' 3',
  '+inserted',
  ' 4',
  ' 5',
  ' 6',
  '@@ -22,7 +23,7 @@ def twenty():',
  ' 22',
  ' 23',
  ' 24',
  '-25',
  '+  25',
  ' 26',
  ' 27',
  ' 28',
];

const FN = [
  'diff --git a/fn.js b/fn.js',
  'index 6bf7123..93502f3 100644',
  '--- a/fn.js',
  '+++ b/fn.js',
  '@@ -6,7 +6,7 @@ function alpha() {',
  '   a5;', '   a6;', '   a7;', '-  a8;', '+  a8 changed;', '   a9;', '   a10;', '   a11;',
  '@@ -20,7 +20,7 @@ function beta() {',
  '   b6;', '   b7;', '   b8;', '-  b9;', '+  b9 changed;', '   b10;', '   b11;', ' }',
];

const ADDED = [
  'diff --git a/added.txt b/added.txt',
  'new file mode 100644',
  'index 0000000..1b02cb2',
  '--- /dev/null',
  '+++ b/added.txt',
  '@@ -0,0 +1,3 @@',
  '+new1',
  '+new2',
  '+new3',
];

const DELETED = [
  'diff --git a/del.txt b/del.txt',
  'deleted file mode 100644',
  'index de98044..0000000',
  '--- a/del.txt',
  '+++ /dev/null',
  '@@ -1,3 +0,0 @@',
  '-a',
  '-b',
  '-c',
];

const RENAME = [
  'diff --git a/ren.txt b/renamed.txt',
  'similarity index 100%',
  'rename from ren.txt',
  'rename to renamed.txt',
];

const MODE = [
  'diff --git a/run.sh b/run.sh',
  'old mode 100644',
  'new mode 100755',
];

test('a modified file with two hunks numbers both sides and keeps the function context', () => {
  const f = one(...MOD);
  assert.equal(f.oldPath, 'mod.txt');
  assert.equal(f.newPath, 'mod.txt');
  assert.equal(f.path, 'mod.txt');
  assert.equal(f.status, 'modified');
  assert.equal(f.binary, false);
  assert.equal(f.similarity, null);
  assert.equal(f.modeOld, null);
  assert.equal(f.modeNew, null);
  assert.deepEqual(f.headerLines, MOD.slice(0, 4));
  assert.equal(f.lineCount, MOD.length);
  assert.equal(f.hunks.length, 2);
  const [h0, h1] = f.hunks;
  assert.deepEqual({ ...h0, lines: undefined }, { index: 0, header: '@@ -1,6 +1,7 @@', oldStart: 1, oldLines: 6, newStart: 1, newLines: 7, context: '', lines: undefined });
  assert.deepEqual(h0.lines, [
    L('context', '1', 1, 1), L('del', '2', 2, null), L('add', '2 changed', null, 2), L('context', '3', 3, 3),
    L('add', 'inserted', null, 4), L('context', '4', 4, 5), L('context', '5', 5, 6), L('context', '6', 6, 7),
  ]);
  assert.equal(h1.index, 1);
  assert.equal(h1.header, '@@ -22,7 +23,7 @@ def twenty():');
  assert.equal(h1.context, 'def twenty():');
  assert.deepEqual([h1.oldStart, h1.oldLines, h1.newStart, h1.newLines], [22, 7, 23, 7]);
  assert.deepEqual(nums(h1), [['c', 22, 23], ['c', 23, 24], ['c', 24, 25], ['d', 25, null], ['a', null, 26], ['c', 26, 27], ['c', 27, 28], ['c', 28, 29]]);
  assert.equal(h1.lines[4].text, '  25');
  assert.deepEqual(fileCounts(f), { added: 3, removed: 2 });

  const g = one(...FN);
  assert.deepEqual(g.hunks.map((h) => h.context), ['function alpha() {', 'function beta() {']);
  assert.deepEqual(g.hunks[1].lines.at(-1), L('context', '}', 26, 26));
  assert.equal(g.hunks[0].lines[0].text, '  a5;', 'only the one-character prefix is removed');
});

test('a hunk header without counts means one line on each side', () => {
  const f = one(
    'diff --git a/has space.txt b/has space.txt',
    'index 5626abf..f719efd 100644',
    '--- a/has space.txt\t',
    '+++ b/has space.txt\t',
    '@@ -1 +1 @@',
    '-one',
    '+two',
  );
  const h = f.hunks[0];
  assert.deepEqual([h.oldStart, h.oldLines, h.newStart, h.newLines, h.context], [1, 1, 1, 1, '']);
  assert.deepEqual(h.lines, [L('del', 'one', 1, null), L('add', 'two', null, 1)]);
  assert.equal(f.path, 'has space.txt', 'the tab Git adds after a name with spaces is not part of it');
  assert.equal(f.oldPath, 'has space.txt');
  const g = one('diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -3 +3,2 @@ ctx', ' same', '+more');
  assert.deepEqual([g.hunks[0].oldLines, g.hunks[0].newLines], [1, 2]);
  assert.deepEqual(nums(g.hunks[0]), [['c', 3, 3], ['a', null, 4]]);
});

test('added and deleted files', () => {
  const a = one(...ADDED);
  assert.deepEqual([a.oldPath, a.newPath, a.path, a.status, a.modeOld, a.modeNew], [null, 'added.txt', 'added.txt', 'added', null, '100644']);
  const h = a.hunks[0];
  assert.deepEqual([h.oldStart, h.oldLines, h.newStart, h.newLines], [0, 0, 1, 3]);
  assert.deepEqual(h.lines, [L('add', 'new1', null, 1), L('add', 'new2', null, 2), L('add', 'new3', null, 3)]);
  assert.deepEqual(fileCounts(a), { added: 3, removed: 0 });
  assert.equal(a.lineCount, ADDED.length);

  const d = one(...DELETED);
  assert.deepEqual([d.oldPath, d.newPath, d.path, d.status, d.modeOld, d.modeNew], ['del.txt', null, 'del.txt', 'deleted', '100644', null]);
  assert.deepEqual(d.hunks[0].lines, [L('del', 'a', 1, null), L('del', 'b', 2, null), L('del', 'c', 3, null)]);
  assert.deepEqual(fileCounts(d), { added: 0, removed: 3 });

  const empty = one('diff --git a/empty.txt b/empty.txt', 'new file mode 100644', 'index 0000000..e69de29');
  assert.deepEqual([empty.oldPath, empty.newPath, empty.status, empty.hunks.length, empty.lineCount], [null, 'empty.txt', 'added', 0, 3]);

  const bare = one('diff --git a/z b/z', '--- /dev/null', '+++ b/z', '@@ -0,0 +1 @@', '+z');
  assert.equal(bare.status, 'added', '/dev/null on --- alone marks an added file');
  const gone = one('diff --git a/z b/z', '--- a/z', '+++ /dev/null', '@@ -1 +0,0 @@', '-z');
  assert.deepEqual([gone.status, gone.oldPath, gone.newPath, gone.path], ['deleted', 'z', null, 'z']);
});

test('renames, copies and mode changes', () => {
  const r = one(...RENAME);
  assert.deepEqual([r.oldPath, r.newPath, r.path, r.status, r.similarity, r.hunks.length, r.lineCount], ['ren.txt', 'renamed.txt', 'renamed.txt', 'renamed', 100, 0, 4]);
  assert.deepEqual(r.headerLines, RENAME);

  const RM = [
    'diff --git a/renmod.txt b/renmod2.txt',
    'similarity index 92%',
    'rename from renmod.txt',
    'rename to renmod2.txt',
    'index 0ff3bbb..6c69c71 100644',
    '--- a/renmod.txt',
    '+++ b/renmod2.txt',
    '@@ -7,7 +7,7 @@',
    ' 7', ' 8', ' 9', '-10', '+ten', ' 11', ' 12', ' 13',
  ];
  const rm = one(...RM);
  assert.deepEqual([rm.oldPath, rm.newPath, rm.status, rm.similarity, rm.hunks.length], ['renmod.txt', 'renmod2.txt', 'renamed', 92, 1]);
  assert.deepEqual(rm.headerLines, RM.slice(0, 7));
  assert.deepEqual(nums(rm.hunks[0]).slice(2, 5), [['c', 9, 9], ['d', 10, null], ['a', null, 10]]);

  const c = one('diff --git a/orig.txt b/copy.txt', 'similarity index 100%', 'copy from orig.txt', 'copy to copy.txt');
  assert.deepEqual([c.oldPath, c.newPath, c.status, c.similarity], ['orig.txt', 'copy.txt', 'copied', 100]);

  const m = one(...MODE);
  assert.deepEqual([m.oldPath, m.newPath, m.status, m.modeOld, m.modeNew, m.hunks.length, m.lineCount], ['run.sh', 'run.sh', 'modified', '100644', '100755', 0, 3]);

  const mh = one('diff --git a/run.sh b/run.sh', 'old mode 100755', 'new mode 100644', 'index 1..2', '--- a/run.sh', '+++ b/run.sh', '@@ -1 +1 @@', '-a', '+b');
  assert.deepEqual([mh.modeOld, mh.modeNew, mh.hunks.length], ['100755', '100644', 1]);
});

test('binary files have no hunks; a binary payload is consumed but kept out of the header', () => {
  const b = one('diff --git a/bin.dat b/bin.dat', 'index 8352675..ef2caff 100644', 'Binary files a/bin.dat and b/bin.dat differ');
  assert.deepEqual([b.path, b.status, b.binary, b.hunks, b.lineCount], ['bin.dat', 'modified', true, [], 3]);

  const added = one('diff --git a/img.png b/img.png', 'new file mode 100644', 'index 0000000..abc', 'Binary files /dev/null and b/img.png differ');
  assert.deepEqual([added.status, added.binary, added.oldPath, added.newPath], ['added', true, null, 'img.png']);

  const P = [
    'diff --git a/bin.dat b/bin.dat',
    'index 8352675d67aed6625ece79af41c27fdb4ee2e867..ef2caffcda6e1bd757164a29c6f81be03d172fd5 100644',
    'GIT binary patch',
    'literal 4',
    'LcmZQzWM%;X01*HQ',
    '',
    'literal 3',
    'KcmZQzWC8#H2LJ>B',
    '',
  ];
  const { files } = parsePatch(text(...P, ...MODE));
  assert.equal(files.length, 2);
  assert.deepEqual([files[0].binary, files[0].hunks, files[0].lineCount], [true, [], P.length]);
  assert.deepEqual(files[0].headerLines, P.slice(0, 3));
  assert.equal(files[1].path, 'run.sh');
});

test('"\\ No newline at end of file" marks the line before it and never becomes a line', () => {
  const both = one(
    'diff --git a/nonl.txt b/nonl.txt', 'index c1b0730..e25f181 100644', '--- a/nonl.txt', '+++ b/nonl.txt',
    '@@ -1 +1 @@', '-x', NL, '+y', NL,
  );
  assert.deepEqual(both.hunks[0].lines, [L('del', 'x', 1, null, true), L('add', 'y', null, 1, true)]);
  assert.equal(both.lineCount, 9);

  const addOnly = one(
    'diff --git a/nonl2.txt b/nonl2.txt', 'index b77b4eb..6e94b48 100644', '--- a/nonl2.txt', '+++ b/nonl2.txt',
    '@@ -1,2 +1,2 @@', ' x', '-y', '+z', NL,
  );
  assert.deepEqual(addOnly.hunks[0].lines, [L('context', 'x', 1, 1), L('del', 'y', 2, null), L('add', 'z', null, 2, true)]);

  // Adding the final newline: only the old side lacked it.
  const delOnly = one('diff --git a/e b/e', 'index 1..2 100644', '--- a/e', '+++ b/e', '@@ -1 +1 @@', '-x', NL, '+x');
  assert.deepEqual(delOnly.hunks[0].lines, [L('del', 'x', 1, null, true), L('add', 'x', null, 1, false)]);
  assert.deepEqual(pairRows(delOnly.hunks[0]).map((r) => [r.kind, r.wsOnly]), [['change', true]]);

  const ctx = one('diff --git a/c b/c', '--- a/c', '+++ b/c', '@@ -1,2 +1,2 @@', '-a', '+b', ' last', NL);
  assert.deepEqual(ctx.hunks[0].lines.at(-1), L('context', 'last', 2, 2, true));
});

test('paths with spaces, quotes, tabs, octal UTF-8 and " b/" inside the name', () => {
  const tab = one(
    'diff --git "a/tab\\there.txt" "b/tab\\there.txt"', 'index 8cc35a3..bac686b 100644',
    '--- "a/tab\\there.txt"', '+++ "b/tab\\there.txt"', '@@ -1 +1 @@', '-tab', '+tab2',
  );
  assert.deepEqual([tab.oldPath, tab.newPath, tab.path], ['tab\there.txt', 'tab\there.txt', 'tab\there.txt']);

  const utf = one('diff --git "a/\\303\\274n\\303\\257.txt" "b/\\303\\274n\\303\\257.txt"', 'old mode 100644', 'new mode 100755');
  assert.equal(utf.path, 'ünï.txt', 'octal escapes are UTF-8 bytes; the diff --git line alone names the file');

  const esc = one('diff --git "a/q\\"uote\\\\back\\nnl" "b/q\\"uote\\\\back\\nnl"', 'old mode 100644', 'new mode 100755');
  assert.equal(esc.path, 'q"uote\\back\nnl');

  const halves = one('diff --git a/x b/y.txt b/x b/y.txt', 'old mode 100644', 'new mode 100755');
  assert.deepEqual([halves.oldPath, halves.newPath], ['x b/y.txt', 'x b/y.txt'], 'equal halves decide the split even with " b/" inside');

  const spaced = one('diff --git a/has space.txt b/has space.txt', 'old mode 100644', 'new mode 100755');
  assert.equal(spaced.path, 'has space.txt');

  const rename = one('diff --git a/x b/y.txt b/x b/y z.txt', 'similarity index 100%', 'rename from x b/y.txt', 'rename to x b/y z.txt');
  assert.deepEqual([rename.oldPath, rename.newPath, rename.status], ['x b/y.txt', 'x b/y z.txt', 'renamed'], 'rename lines settle an ambiguous split');

  const markers = one('diff --git a/x b/y.txt b/x b/y z.txt', 'index 1..2 100644', '--- a/x b/y.txt\t', '+++ b/x b/y z.txt\t', '@@ -1 +1 @@', '-k', '+k2');
  assert.deepEqual([markers.oldPath, markers.newPath], ['x b/y.txt', 'x b/y z.txt'], '---/+++ settle an ambiguous split');

  const plainRename = one('diff --git a/old name.txt b/new name.txt', 'similarity index 100%', 'rename from old name.txt', 'rename to new name.txt');
  assert.deepEqual([plainRename.oldPath, plainRename.newPath], ['old name.txt', 'new name.txt']);

  const split = parsePatch(text('diff --git a/one b/two', 'old mode 100644', 'new mode 100755')).files[0];
  assert.deepEqual([split.oldPath, split.newPath], ['one', 'two'], 'without other lines, split at the last " b/"');

  const mixed = one('diff --git a/plain.txt "b/tab\\there.txt"', 'similarity index 100%', 'rename from plain.txt', 'rename to "tab\\there.txt"');
  assert.deepEqual([mixed.oldPath, mixed.newPath], ['plain.txt', 'tab\there.txt']);
  const mixedLine = one('diff --git a/plain.txt "b/tab\\there.txt"', 'old mode 100644', 'new mode 100755');
  assert.deepEqual([mixedLine.oldPath, mixedLine.newPath], ['plain.txt', 'tab\there.txt']);

  const stamped = one('diff --git a/x b/x', '--- a/x\t2024-01-02 03:04:05.000000000 +0000', '+++ b/x\t2024-01-02 03:04:06.000000000 +0000', '@@ -1 +1 @@', '-a', '+b');
  assert.deepEqual([stamped.oldPath, stamped.newPath], ['x', 'x']);

  const oneStrip = one('diff --git a/a/b/c b/a/b/c', 'old mode 100644', 'new mode 100755');
  assert.deepEqual([oneStrip.oldPath, oneStrip.newPath], ['a/b/c', 'a/b/c'], 'exactly one prefix is stripped');
});

test('several files split apart, the preface is ignored and lineCount adds up', () => {
  const preface = ['From 0123abcd Mon Sep 17 00:00:00 2001', 'Subject: [PATCH] stray text', ''];
  const body = [...MOD, ...ADDED, ...RENAME];
  const { files } = parsePatch(text(...preface, ...body));
  assert.deepEqual(files.map((f) => [f.path, f.status]), [['mod.txt', 'modified'], ['added.txt', 'added'], ['renamed.txt', 'renamed']]);
  assert.deepEqual(files.map((f) => f.lineCount), [MOD.length, ADDED.length, RENAME.length]);
  assert.equal(files.reduce((n, f) => n + f.lineCount, 0), body.length);
  assert.deepEqual(files.map((f) => f.headerLines[0]), [MOD[0], ADDED[0], RENAME[0]]);

  assert.deepEqual(parsePatch(''), { files: [] });
  assert.deepEqual(parsePatch(null), { files: [] });
  assert.deepEqual(parsePatch('no diff here\n'), { files: [] });
});

test('input as lines equals input as text, and CRLF equals LF', () => {
  const lines = [...MOD, ...DELETED, ...FN, 'diff --git a/n b/n', '--- a/n', '+++ b/n', '@@ -1 +1 @@', '-x', NL, '+y'];
  const lf = parsePatch(text(...lines));
  assert.equal(lf.files.length, 4);
  assert.deepEqual(parsePatch(lines), lf);
  assert.deepEqual(parsePatch(text(...lines).replace(/\n/g, '\r\n')), lf);
  assert.deepEqual(parsePatch(lines.map((l) => `${l}\r`)), lf);
  assert.deepEqual(parsePatch(lines.join('\n')), lf, 'a missing final newline changes nothing');
});

test('an empty raw line inside a hunk is an empty context line', () => {
  const f = one('diff --git a/e b/e', '--- a/e', '+++ b/e', '@@ -1,3 +1,3 @@', ' a', '', '-b', '+c');
  assert.deepEqual(f.hunks[0].lines, [L('context', 'a', 1, 1), L('context', '', 2, 2), L('del', 'b', 3, null), L('add', 'c', null, 3)]);
  assert.equal(f.lineCount, 8);
  const after = parsePatch(['diff --git a/e b/e', '--- a/e', '+++ b/e', '@@ -1 +1 @@', '-b', '+c', '', 'trailing']).files[0];
  assert.equal(after.hunks[0].lines.length, 2, 'once the counts are met an empty line ends the hunk');
  assert.equal(after.lineCount, 6);
  const oneSide = parsePatch(['diff --git a/e b/e', '--- a/e', '+++ b/e', '@@ -1,2 +1 @@', ' a', '', '-b']).files[0];
  assert.deepEqual(oneSide.hunks[0].lines, [L('context', 'a', 1, 1)], 'an empty line is context only while both sides expect lines');
});

test('the header counts bound a hunk; other lines end the file; a cut-off hunk keeps what it has', () => {
  const sig = parsePatch(text('diff --git a/s b/s', '--- a/s', '+++ b/s', '@@ -1,2 +1,2 @@', ' k', '-a', '+b', '-- ', '2.43.0', ...MODE)).files;
  assert.deepEqual(sig[0].hunks[0].lines.map((l) => l.text), ['k', 'a', 'b'], 'a format-patch signature is not a deletion');
  assert.equal(sig[0].lineCount, 7);
  assert.equal(sig[1].path, 'run.sh');
  const bare = parsePatch(text(...RENAME, '-- ', '2.43.0', '')).files;
  assert.deepEqual([bare.length, bare[0].lineCount, bare[0].headerLines], [1, RENAME.length, RENAME], 'nor is it a header line of a file without hunks');

  const cut = parsePatch(MOD.slice(0, 9)).files[0];
  assert.equal(cut.hunks.length, 1);
  assert.deepEqual(nums(cut.hunks[0]), [['c', 1, 1], ['d', 2, null], ['a', null, 2], ['c', 3, 3]]);
  assert.equal(cut.lineCount, 9);

  const next = parsePatch([...MOD.slice(0, 9), ...ADDED]).files;
  assert.deepEqual(next.map((f) => [f.path, f.lineCount]), [['mod.txt', 9], ['added.txt', ADDED.length]], 'a diff --git line ends an unfinished hunk');

  const junk = parsePatch(['diff --git a/j b/j', '--- a/j', '+++ b/j', 'not a hunk', '@@ -1 +1 @@', '-a', '+b']).files[0];
  assert.deepEqual([junk.hunks.length, junk.lineCount], [0, 3]);
  const badHeader = parsePatch(['diff --git a/j b/j', '--- a/j', '+++ b/j', '@@ nonsense @@', '-a']).files[0];
  assert.deepEqual([badHeader.hunks.length, badHeader.lineCount], [0, 3]);
});

const CHANGES = one(
  'diff --git a/p b/p', '--- a/p', '+++ b/p',
  '@@ -1,7 +1,8 @@', ' keep', '-alpha  beta', '-gamma', '+alpha beta', '+GAMMA', '+extra', ' mid', '-only gone', ' mid2', '+only new', ' end',
);

test('pairRows pairs each del run with the add run after it', () => {
  const h = CHANGES.hunks[0];
  const rows = pairRows(h);
  assert.deepEqual(rows.map((r) => [r.kind, r.left?.text ?? null, r.right?.text ?? null, r.wsOnly]), [
    ['context', 'keep', 'keep', false],
    ['change', 'alpha  beta', 'alpha beta', true],
    ['change', 'gamma', 'GAMMA', false],
    ['add', null, 'extra', false],
    ['context', 'mid', 'mid', false],
    ['del', 'only gone', null, false],
    ['context', 'mid2', 'mid2', false],
    ['add', null, 'only new', false],
    ['context', 'end', 'end', false],
  ]);
  assert.equal(rows[0].left, rows[0].right, 'a context row shows the same line on both sides');
  assert.equal(rows[1].left, h.lines[1]);
  assert.equal(rows[1].right, h.lines[3]);
  assert.deepEqual([rows[1].left.oldNo, rows[1].right.newNo, rows[3].right.newNo, rows[5].left.oldNo, rows[7].right.newNo], [2, 2, 4, 5, 7]);

  const moreDels = one('diff --git a/q b/q', '--- a/q', '+++ b/q', '@@ -1,3 +1,1 @@', '-a', '-b', '-c', '+A');
  assert.deepEqual(pairRows(moreDels.hunks[0]).map((r) => r.kind), ['change', 'del', 'del']);
  const two = one('diff --git a/q b/q', '--- a/q', '+++ b/q', '@@ -1,2 +1,2 @@', '-a', '+b', '-c', '+d');
  assert.deepEqual(pairRows(two.hunks[0]).map((r) => [r.kind, r.left.text, r.right.text]), [['change', 'a', 'b'], ['change', 'c', 'd']], 'a del run after adds starts a new pairing');
  assert.deepEqual(pairRows(one(...ADDED).hunks[0]).map((r) => [r.kind, r.left, r.right.newNo]), [['add', null, 1], ['add', null, 2], ['add', null, 3]]);
  assert.deepEqual(pairRows(one(...DELETED).hunks[0]).map((r) => [r.kind, r.left.oldNo, r.right]), [['del', 1, null], ['del', 2, null], ['del', 3, null]]);
  assert.deepEqual(pairRows({ lines: [] }), []);
});

test('whitespaceOnly compares with every whitespace character removed', () => {
  assert.equal(whitespaceOnly('a  b', 'a b'), true);
  assert.equal(whitespaceOnly('\tif (x) {', '    if(x){  '), true);
  assert.equal(whitespaceOnly('a b', 'ab'), true);
  assert.equal(whitespaceOnly('same', 'same'), true);
  assert.equal(whitespaceOnly('', '   '), true);
  assert.equal(whitespaceOnly('a b', 'a c'), false);
  assert.equal(whitespaceOnly('ab', 'ba'), false);
});

test('unifiedRows marks whitespace-only pairs and can fold each into one context row', () => {
  const h = CHANGES.hunks[0];
  const rows = unifiedRows(h);
  assert.deepEqual(rows.map((r) => [r.kind, r.text, r.oldNo, r.newNo, r.wsOnly]), [
    ['context', 'keep', 1, 1, false],
    ['del', 'alpha  beta', 2, null, true],
    ['del', 'gamma', 3, null, false],
    ['add', 'alpha beta', null, 2, true],
    ['add', 'GAMMA', null, 3, false],
    ['add', 'extra', null, 4, false],
    ['context', 'mid', 4, 5, false],
    ['del', 'only gone', 5, null, false],
    ['context', 'mid2', 6, 6, false],
    ['add', 'only new', null, 7, false],
    ['context', 'end', 7, 8, false],
  ]);
  assert.ok(rows.every((r) => !('folded' in r)));
  assert.deepEqual(rows[0], { ...h.lines[0], wsOnly: false });
  assert.equal(h.lines[1].wsOnly, undefined, 'the parsed lines are not changed');

  const folded = unifiedRows(h, { foldWhitespace: true });
  assert.deepEqual(folded[1], { kind: 'context', text: 'alpha beta', oldNo: 2, newNo: 2, wsOnly: true, folded: true, noNewline: false });
  assert.deepEqual(folded.map((r) => [r.kind, r.text, r.oldNo, r.newNo]), [
    ['context', 'keep', 1, 1],
    ['context', 'alpha beta', 2, 2],
    ['del', 'gamma', 3, null],
    ['add', 'GAMMA', null, 3],
    ['add', 'extra', null, 4],
    ['context', 'mid', 4, 5],
    ['del', 'only gone', 5, null],
    ['context', 'mid2', 6, 6],
    ['add', 'only new', null, 7],
    ['context', 'end', 7, 8],
  ]);
  assert.equal(folded.filter((r) => r.folded).length, 1);
  assert.ok(folded.filter((r) => !r.folded).every((r) => r.wsOnly === false));

  // A fold after an ordinary pair: the block splits so both sides stay in order.
  const late = one('diff --git a/q b/q', '--- a/q', '+++ b/q', '@@ -1,3 +1,2 @@', '-a', '-x  y', '-gone', '+b', '+x y');
  assert.deepEqual(unifiedRows(late.hunks[0]).map((r) => [r.kind, r.text, r.wsOnly]), [
    ['del', 'a', false], ['del', 'x  y', true], ['del', 'gone', false], ['add', 'b', false], ['add', 'x y', true],
  ]);
  assert.deepEqual(unifiedRows(late.hunks[0], { foldWhitespace: true }).map((r) => [r.kind, r.text, r.oldNo, r.newNo, !!r.folded]), [
    ['del', 'a', 1, null, false], ['add', 'b', null, 1, false], ['context', 'x y', 2, 2, true], ['del', 'gone', 3, null, false],
  ]);

  const nonl = one('diff --git a/e b/e', '--- a/e', '+++ b/e', '@@ -1 +1 @@', '-x ', NL, '+x');
  assert.deepEqual(unifiedRows(nonl.hunks[0], { foldWhitespace: true }), [
    { kind: 'context', text: 'x', oldNo: 1, newNo: 1, wsOnly: true, folded: true, noNewline: false },
  ], 'the folded row takes the add line’s noNewline');

  const plain = unifiedRows(one(...MOD).hunks[0], { foldWhitespace: true });
  assert.deepEqual(plain, one(...MOD).hunks[0].lines.map((l) => ({ ...l, wsOnly: false })), 'nothing to fold leaves the order as is');
});

const U0 = one(
  'diff --git a/u b/u', '--- a/u', '+++ b/u',
  '@@ -2 +2 @@', '-two', '+TWO',
  '@@ -5,0 +6,2 @@', '+ins1', '+ins2',
  '@@ -9,2 +10,0 @@', '-nine', '-ten',
);

test('gaps list the unchanged ranges around and between hunks', () => {
  const g = gaps(one(...FN));
  assert.deepEqual(g, [
    { before: null, after: 0, oldFrom: 1, oldTo: 5, newFrom: 1, newTo: 5, lines: 5 },
    { before: 0, after: 1, oldFrom: 13, oldTo: 19, newFrom: 13, newTo: 19, lines: 7 },
  ]);
  assert.deepEqual(gaps(one(...FN), { total: 26 }), g, 'no trailing gap when the last hunk reaches the end');

  const mod = one(...MOD);
  assert.deepEqual(gaps(mod), [{ before: 0, after: 1, oldFrom: 7, oldTo: 21, newFrom: 8, newTo: 22, lines: 15 }], 'a hunk at line 1 leaves no leading gap');
  assert.deepEqual(gaps(mod, { total: 31 }).at(-1), { before: 1, after: null, oldFrom: 29, oldTo: 30, newFrom: 30, newTo: 31, lines: 2 });

  const adjacent = one('diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@', ' a', '-b', '+B', '@@ -3,2 +3,2 @@', ' c', '-d', '+D');
  assert.deepEqual(gaps(adjacent), [], 'adjacent hunks leave no zero-line gap');
  assert.deepEqual(gaps(adjacent, { total: 4 }), []);
  assert.deepEqual(gaps(adjacent, { total: 5 }), [{ before: 1, after: null, oldFrom: 5, oldTo: 5, newFrom: 5, newTo: 5, lines: 1 }]);

  assert.deepEqual(gaps(U0, { total: 12 }), [
    { before: null, after: 0, oldFrom: 1, oldTo: 1, newFrom: 1, newTo: 1, lines: 1 },
    { before: 0, after: 1, oldFrom: 3, oldTo: 5, newFrom: 3, newTo: 5, lines: 3 },
    { before: 1, after: 2, oldFrom: 6, oldTo: 8, newFrom: 8, newTo: 10, lines: 3 },
    { before: 2, after: null, oldFrom: 11, oldTo: 12, newFrom: 11, newTo: 12, lines: 2 },
  ], 'zero-line sides (-U0) sit just after their start line');

  assert.deepEqual(gaps(one(...ADDED), { total: 3 }), []);
  assert.deepEqual(gaps(one(...DELETED), { total: 0 }), []);
  assert.deepEqual(gaps(one(...RENAME), { total: 20 }), [], 'no hunks, no gaps');
  assert.deepEqual(gaps(one(...MODE)), []);
});

test('hunkAt finds the hunk holding a line; nearestHunk anchors a line in unchanged context', () => {
  const mod = one(...MOD);
  assert.equal(hunkAt(mod, { newNo: 1 }), 0);
  assert.equal(hunkAt(mod, { newNo: 7 }), 0);
  assert.equal(hunkAt(mod, { newNo: 8 }), -1);
  assert.equal(hunkAt(mod, { newNo: 23 }), 1);
  assert.equal(hunkAt(mod, { newNo: 29 }), 1);
  assert.equal(hunkAt(mod, { newNo: 30 }), -1);
  assert.equal(hunkAt(mod, { oldNo: 6 }), 0);
  assert.equal(hunkAt(mod, { oldNo: 7 }), -1);
  assert.equal(hunkAt(mod, { oldNo: 28 }), 1);
  assert.equal(hunkAt(mod, { newNo: 3, oldNo: 25 }), 0, 'the new side wins when both are given');
  assert.equal(hunkAt(mod, {}), -1);
  assert.equal(hunkAt(one(...RENAME), { newNo: 1 }), -1);

  assert.equal(hunkAt(U0, { newNo: 2 }), 0);
  assert.equal(hunkAt(U0, { newNo: 6 }), 1);
  assert.equal(hunkAt(U0, { newNo: 7 }), 1);
  assert.equal(hunkAt(U0, { newNo: 10 }), -1);
  assert.equal(hunkAt(U0, { newNo: 11 }), -1, 'a hunk with no new lines holds no new line');
  assert.equal(hunkAt(U0, { oldNo: 9 }), 2);
  assert.equal(hunkAt(U0, { oldNo: 5 }), -1, 'a hunk with no old lines holds no old line');

  assert.equal(nearestHunk(mod, { newNo: 3 }), 0);
  assert.equal(nearestHunk(mod, { newNo: 15 }), 0, 'a tie goes to the earlier hunk');
  assert.equal(nearestHunk(mod, { newNo: 16 }), 1);
  assert.equal(nearestHunk(mod, { newNo: 500 }), 1);
  assert.equal(nearestHunk(U0, { newNo: 4 }), 0);
  assert.equal(nearestHunk(U0, { newNo: 5 }), 1);
  assert.equal(nearestHunk(U0, { newNo: 10 }), 2);
  assert.equal(nearestHunk(U0, { newNo: 1 }), 0);
  assert.equal(nearestHunk(one(...RENAME), { newNo: 3 }), -1);
  assert.equal(nearestHunk(mod, { newNo: null }), -1);

  assert.deepEqual(fileCounts(mod), { added: 3, removed: 2 });
  assert.deepEqual(fileCounts(U0), { added: 3, removed: 3 });
  assert.deepEqual(fileCounts(one(...RENAME)), { added: 0, removed: 0 });
});

test('a 50,000-line diff and very long lines parse quickly', () => {
  const lines = [];
  let files = 0;
  while (lines.length < 50000) {
    const name = `src/file-${files++}.js`;
    lines.push(`diff --git a/${name} b/${name}`, 'index 1111111..2222222 100644', `--- a/${name}`, `+++ b/${name}`);
    for (let h = 0; h < 40; h++) {
      const s = h * 20 + 1;
      lines.push(`@@ -${s},7 +${s},7 @@ function f${h}() {`, '  a', '  b', '  c', `-  old ${h}`, `+  new  ${h}`, '  d', '  e', '  f');
    }
  }
  const long = 'x'.repeat(200000);
  lines.push(
    `diff --git a/${' b/'.repeat(20000)}z b/${' b/'.repeat(20000)}y`,
    `--- a/${long}`, `+++ b/${long}`,
    `@@ -1,2 +1,2 @@ ${long}`, ` ${long}`, `-${long} ${long}`, `+${long}${long}`,
    `diff --git a/b b/b`, `@@ -${'1'.repeat(100000)}`,
  );
  const input = text(...lines);
  const t0 = performance.now();
  const parsed = parsePatch(input);
  const ms = performance.now() - t0;
  assert.ok(ms < 2000, `parsed ${lines.length} lines in ${ms.toFixed(0)} ms`);
  assert.equal(parsed.files.length, files + 2);
  assert.equal(parsed.files.reduce((n, f) => n + f.lineCount, 0), lines.length - 1, 'every line but the broken hunk header is consumed');
  const big = parsed.files.at(-2);
  assert.equal(big.hunks[0].context, long);
  assert.equal(pairRows(big.hunks[0])[1].wsOnly, true);
  const t1 = performance.now();
  for (const f of parsed.files) for (const h of f.hunks) { pairRows(h); unifiedRows(h, { foldWhitespace: true }); }
  assert.ok(performance.now() - t1 < 2000, 'rows for every hunk are quick too');
});
