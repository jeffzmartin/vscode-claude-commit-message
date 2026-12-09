import assert from 'node:assert/strict';
import { test } from 'node:test';
import { truncatePatch, waterFillCap } from '../src/core/budget';
import { compareVersions, parseResult } from '../src/core/claude';
import { PatchSplitter, parseNameStatusZ, parseNumstatZ, sectionPaths, unquoteCPath } from '../src/core/git';
import { GlobSet } from '../src/core/glob';
import { makeChunks, mapLimit } from '../src/core/pipeline';
import { cleanMessage, finalUserPrompt, renderContext, renderOverview } from '../src/core/prompts';
import { FileChange } from '../src/core/types';

test('GlobSet matches names anywhere and paths from the root', () => {
  const g = new GlobSet(['package-lock.json', '*.min.js', 'dist/**', '**/*.snap', '{a,b}.txt']);
  assert.ok(g.matches('package-lock.json'));
  assert.ok(g.matches('web/app/package-lock.json'));
  assert.ok(g.matches('static/vendor.min.js'));
  assert.ok(!g.matches('static/vendor.js'));
  assert.ok(g.matches('dist/x/y.js'));
  assert.ok(!g.matches('src/dist/y.js'));
  assert.ok(g.matches('test/__snapshots__/a.test.ts.snap'));
  assert.ok(g.matches('root.snap'));
  assert.ok(g.matches('deep/b.txt'));
  assert.ok(!g.matches('c.txt'));
});

test('waterFillCap shares the budget fairly', () => {
  assert.equal(waterFillCap([10, 20, 30], 100), Infinity);
  // 10 fits; remaining 50 split between 2 → 25 each.
  assert.equal(waterFillCap([10, 100, 100], 60), 25);
  const sizes = [5, 1000, 2000, 50, 3000];
  const cap = waterFillCap(sizes, 1000);
  const total = sizes.reduce((s, x) => s + Math.min(x, cap), 0);
  assert.ok(total <= 1000 && total > 990, `total ${total}`);
});

test('truncatePatch cuts at a line boundary and reports dropped lines', () => {
  const patch = Array.from({ length: 100 }, (_, i) => `+line ${i}`).join('\n') + '\n';
  const t = truncatePatch(patch, 200);
  assert.ok(t.truncated);
  assert.ok(t.text.length <= 200, `length ${t.text.length}`);
  assert.ok(t.text.startsWith('+line 0\n'));
  assert.match(t.text, /diff truncated: \d+ more line/);
  assert.equal(truncatePatch('short\n', 100).truncated, false);
});

test('parseNameStatusZ handles renames, copies and spaces', () => {
  const out = 'M\0src/a b.ts\0R087\0old name.ts\0new name.ts\0A\0x\0C100\0c1\0c2\0D\0gone\0';
  assert.deepEqual(parseNameStatusZ(out), [
    { status: 'M', path: 'src/a b.ts' },
    { status: 'R087', oldPath: 'old name.ts', path: 'new name.ts' },
    { status: 'A', path: 'x' },
    { status: 'C100', oldPath: 'c1', path: 'c2' },
    { status: 'D', path: 'gone' },
  ]);
});

test('parseNumstatZ handles renames, binaries and tabs in names', () => {
  const out = '3\t1\tsrc/a.ts\0-\t-\timg.png\0' + '0\t0\t\0old.ts\0new.ts\0' + '1\t0\twith\ttab.txt\0';
  assert.deepEqual(parseNumstatZ(out), [
    { path: 'src/a.ts', additions: 3, deletions: 1, binary: false },
    { path: 'img.png', additions: undefined, deletions: undefined, binary: true },
    { oldPath: 'old.ts', path: 'new.ts', additions: 0, deletions: 0, binary: false },
    { path: 'with\ttab.txt', additions: 1, deletions: 0, binary: false },
  ]);
});

test('PatchSplitter splits sections across arbitrary chunk boundaries and caps size', () => {
  const big = Array.from({ length: 1000 }, (_, i) => `+x${i}`).join('\n');
  const input =
    'diff --git a/a b/a\nindex 1..2\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n' +
    `diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -0,0 +1,1000 @@\n${big}\n` +
    'diff --git a/c b/c\n+c\n';
  for (const step of [1, 7, 64, input.length]) {
    const s = new PatchSplitter(() => 200);
    for (let i = 0; i < input.length; i += step) {
      s.push(input.slice(i, i + step));
    }
    const sections = s.end();
    assert.equal(sections.length, 3, `step ${step}`);
    assert.equal(sections[0].header, 'diff --git a/a b/a');
    assert.ok(sections[0].text.endsWith('+new\n'));
    assert.ok(sections[1].truncated);
    assert.ok(sections[1].text.length <= 200);
    assert.ok(sections[1].droppedLines > 900);
    assert.equal(sections[2].text, 'diff --git a/c b/c\n+c\n');
  }
});

test('PatchSplitter keeps memory bounded on a single enormous line', () => {
  const s = new PatchSplitter(() => 1000);
  s.push('diff --git a/m b/m\n+');
  for (let i = 0; i < 50; i++) {
    s.push('x'.repeat(100000));
  }
  s.push('\ndiff --git a/n b/n\n+n\n');
  const sections = s.end();
  assert.equal(sections.length, 2);
  assert.ok(sections[0].text.length <= 1000);
  assert.ok(sections[0].truncated);
  assert.equal(sections[1].header, 'diff --git a/n b/n');
});

function fc(p: string, size: number): FileChange {
  return { path: p, status: 'M', binary: false, patch: 'x'.repeat(size), truncated: false, additions: 1, deletions: 1 };
}

test('makeChunks respects the size limit and directory boundaries', () => {
  const files = [fc('a/1', 40), fc('a/2', 40), fc('b/1', 40), fc('b/2', 90), fc('c/1', 10)];
  const chunks = makeChunks(files, 100);
  for (const c of chunks) {
    const size = c.reduce((s, f) => s + f.patch.length, 0);
    assert.ok(size <= 100 || c.length === 1);
  }
  assert.deepEqual(
    chunks.map((c) => c.map((f) => f.path)),
    [['a/1', 'a/2'], ['b/1'], ['b/2', 'c/1']],
  );
  assert.equal(makeChunks([fc('huge', 500)], 100).length, 1);
});

test('makeChunks makes as few groups as the limit allows, evenly sized', () => {
  // 10 directories of 10 files, 1000 chars in all: 4 groups of 300 at most.
  const files = Array.from({ length: 100 }, (_, i) => fc(`d${Math.floor(i / 10)}/src/f${i % 10}`, 10));
  const sizes = makeChunks(files, 300).map((c) => c.reduce((s, f) => s + f.patch.length, 0));
  assert.deepEqual(sizes, [250, 250, 250, 250]);
});

test('mapLimit limits concurrency, keeps order and surfaces the first real error', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
  assert.equal(peak, 2);

  let failCalled = 0;
  await assert.rejects(
    mapLimit(
      [1, 2, 3],
      3,
      async (n) => {
        if (n === 2) {
          throw new Error('boom');
        }
        return n;
      },
      () => failCalled++,
    ),
    /boom/,
  );
  assert.ok(failCalled >= 1);
});

test('cleanMessage strips fences, labels and quotes', () => {
  assert.equal(cleanMessage('```\nAdd x\n\nBody\n```'), 'Add x\n\nBody');
  assert.equal(cleanMessage('```text\nAdd x\n```'), 'Add x');
  assert.equal(cleanMessage('Commit message:\n\nFix y'), 'Fix y');
  assert.equal(cleanMessage('"Fix y"'), 'Fix y');
  assert.equal(cleanMessage('Fix "y" handling'), 'Fix "y" handling');
  assert.equal(cleanMessage('Subject   \n\n\n\nBody  '), 'Subject\n\nBody');
});

test('parseResult tolerates noise before the JSON', () => {
  assert.equal(parseResult('warning: something\n{"result":"hi","is_error":false}\n')?.result, 'hi');
  assert.equal(parseResult('{"result":"ok"}')?.result, 'ok');
  assert.equal(parseResult('garbage'), undefined);
});

test('compareVersions orders semver-like strings', () => {
  assert.ok(compareVersions('2.1.339', '2.1.40') > 0);
  assert.ok(compareVersions('2.1.3', '2.1.3') === 0);
  assert.deepEqual(['1.0.0', '10.0.0', '2.0.0'].sort((a, b) => compareVersions(b, a)), ['10.0.0', '2.0.0', '1.0.0']);
});

test('renderOverview switches to per-directory totals for huge changesets', () => {
  const files: FileChange[] = Array.from({ length: 2000 }, (_, i) => ({
    path: `pkg${i % 7}/sub${i % 3}/file${i}.ts`,
    status: 'M',
    binary: false,
    patch: '',
    truncated: false,
    additions: i % 50,
    deletions: 1,
  }));
  const text = renderOverview({ mode: 'staged', files, untrackedCount: 0, initial: false });
  assert.match(text, /Totals: 2000 file\(s\)/);
  assert.match(text, /Changes by directory:/);
  assert.match(text, /Largest 150 file changes:/);
  assert.ok(text.length < 30000, `overview length ${text.length}`);
});

test('sectionPaths and unquoteCPath read every header form', () => {
  assert.deepEqual(sectionPaths('diff --git a/x b/x'), ['x']);
  assert.ok(sectionPaths('diff --git a/a b/c b/a b/c').includes('a b/c'));
  assert.deepEqual(sectionPaths('diff --git a/old.ts b/new.ts'), ['new.ts']);
  assert.deepEqual(sectionPaths('diff --git "a/z\\"q.txt" "b/z\\"q.txt"'), ['z"q.txt']);
  assert.deepEqual(sectionPaths('diff --git a/plain "b/new\\"q"'), ['new"q']);
  assert.deepEqual(sectionPaths('diff --cc conflict.txt'), ['conflict.txt']);
  assert.deepEqual(sectionPaths('* Unmerged path c.txt'), ['c.txt']);
  assert.equal(unquoteCPath('"\\303\\251\\ttab\\\\"'), 'é\ttab\\');
});

test('GlobSet treats a trailing slash as a directory', () => {
  const g = new GlobSet(['build/', 'src/gen/']);
  assert.ok(g.matches('build/a.js'));
  assert.ok(g.matches('pkg/build/a.js'));
  assert.ok(g.matches('src/gen/x.ts'));
  assert.ok(!g.matches('lib/src/gen/x.ts'));
  assert.ok(!g.matches('builder.js'));
});

test('initial commit: overview and context say so, and history is not shown', () => {
  const files: FileChange[] = [{ path: 'a.txt', status: 'A', additions: 1, deletions: 0, binary: false, patch: '', truncated: false }];
  assert.match(renderOverview({ mode: 'staged', files, untrackedCount: 0, initial: true }), /initial commit/);
  assert.doesNotMatch(renderOverview({ mode: 'staged', files, untrackedCount: 0, initial: false }), /initial commit/);

  const initial = renderContext({ branch: 'main', recentSubjects: [], initialCommit: true });
  assert.match(initial, /initial commit of this repository/);
  assert.match(initial, /Initial commit/);
  assert.match(initial, /Current branch: main/);

  const later = renderContext({ recentSubjects: ['Fix thing'] });
  assert.doesNotMatch(later, /initial commit/);
  assert.match(later, /- Fix thing/);
  // Recent subjects turned off (or only merges) is not the same as no history.
  assert.doesNotMatch(renderContext({ recentSubjects: [] }), /initial commit|no earlier commits/);

  const prompt = finalUserPrompt({ context: { recentSubjects: [], initialCommit: true }, overview: 'x', diffs: '' });
  assert.match(prompt, /<repository_context>\nThis is the initial commit/);
});
