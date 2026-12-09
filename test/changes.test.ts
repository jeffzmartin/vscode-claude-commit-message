import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { collectChanges } from '../src/core/changes';
import { Git } from '../src/core/git';
import { baseSettings } from './helpers';


const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(): { dir: string; git: (...args: string[]) => string; write: (p: string, c: string | Buffer) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-test-'));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'main');
  const write = (p: string, c: string | Buffer) => {
    const abs = join(dir, p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  };
  return { dir, git, write };
}

test('staged changes win over unstaged and untracked ones', async () => {
  const r = repo();
  r.write('a.txt', 'one\n');
  r.write('b.txt', 'two\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  r.write('a.txt', 'one changed\n');
  r.write('b.txt', 'two changed\n');
  r.write('new.txt', 'untracked\n');
  r.git('add', 'a.txt');

  const cs = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  assert.equal(cs.mode, 'staged');
  assert.deepEqual(cs.files.map((f) => f.path), ['a.txt']);
  assert.match(cs.files[0].patch, /\+one changed/);
});

test('without staged changes, all tracked and untracked changes are used', async () => {
  const r = repo();
  r.write('a.txt', 'one\n');
  r.write('old name.txt', 'x\n'.repeat(20));
  r.write('gone.txt', 'bye\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  r.write('a.txt', 'one changed\n');
  r.git('mv', 'old name.txt', 'new näme.txt');
  r.git('reset', '-q'); // unstage the rename; working tree keeps it
  r.git('rm', '-q', '--cached', 'gone.txt');
  r.git('reset', '-q');
  rmSync(join(r.dir, 'gone.txt'));
  r.write('dir/untracked file.ts', 'export const x = 1;\n');
  r.write('img.bin', Buffer.from([0, 1, 2, 3, 0, 255]));
  r.write('package-lock.json', '{"lockfileVersion": 3}\n');

  const cs = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  assert.equal(cs.mode, 'all');
  const byPath = new Map(cs.files.map((f) => [f.path, f]));
  assert.match(byPath.get('a.txt')!.patch, /\+one changed/);
  assert.equal(byPath.get('gone.txt')!.status, 'D');
  assert.equal(byPath.get('dir/untracked file.ts')!.status, '?');
  assert.match(byPath.get('dir/untracked file.ts')!.patch, /\+export const x = 1;/);
  assert.equal(byPath.get('img.bin')!.omitted, 'binary');
  assert.equal(byPath.get('package-lock.json')!.omitted, 'excluded-pattern');
  assert.equal(byPath.get('package-lock.json')!.patch, '');
  // The renamed file is untracked under its new name and deleted under the old one.
  assert.ok(byPath.has('new näme.txt'));
  assert.equal(byPath.get('old name.txt')?.status, 'D');
});

test('staged renames, unicode names and binary files are matched to the right diff', async () => {
  const r = repo();
  r.write('src/old name.ts', 'export function f() {\n  return 1;\n}\n'.repeat(5));
  r.write('logo.png', Buffer.from([137, 80, 78, 71, 0, 0, 0, 1]));
  r.write('z.txt', 'z\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  r.git('mv', 'src/old name.ts', 'src/new näme.ts');
  r.write('logo.png', Buffer.from([137, 80, 78, 71, 0, 0, 0, 2]));
  r.write('z.txt', 'zz\n');
  r.write('quote"d.txt', 'q\n');
  r.git('add', '-A');

  const cs = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  const byPath = new Map(cs.files.map((f) => [f.path, f]));
  const renamed = byPath.get('src/new näme.ts')!;
  assert.equal(renamed.status, 'R');
  assert.equal(renamed.oldPath, 'src/old name.ts');
  assert.match(renamed.patch, /rename from src\/old name\.ts/);
  assert.equal(byPath.get('logo.png')!.omitted, 'binary');
  assert.match(byPath.get('z.txt')!.patch, /\+zz/);
  assert.match(byPath.get('quote"d.txt')!.patch, /\+q/);
});

test('initial commit with nothing committed yet', async () => {
  const r = repo();
  r.write('a.txt', 'hello\n');
  const all = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  assert.equal(all.mode, 'all');
  assert.equal(all.initial, true);
  assert.deepEqual(all.files.map((f) => [f.path, f.status]), [['a.txt', '?']]);

  r.git('add', '.');
  const staged = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  assert.equal(staged.mode, 'staged');
  assert.equal(staged.initial, true);
  assert.equal(staged.files[0].status, 'A');
  assert.match(staged.files[0].patch, /\+hello/);

  r.git('commit', '-qm', 'init');
  r.write('a.txt', 'hello again\n');
  const later = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  assert.equal(later.initial, false);
});

test('linguist-generated files are excluded and large diffs are capped', async () => {
  const r = repo();
  r.write('.gitattributes', 'gen/** linguist-generated\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  r.write('gen/api.ts', 'export const generated = 1;\n');
  r.write('big.txt', Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n') + '\n');
  r.git('add', '.');

  const cs = await collectChanges(new Git('git', r.dir), {
    settings: { ...baseSettings, maxFileDiffChars: 2000 },
  });
  const byPath = new Map(cs.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('gen/api.ts')!.omitted, 'generated');
  const big = byPath.get('big.txt')!;
  assert.ok(big.truncated);
  assert.ok(big.patch.length < 2200, `patch ${big.patch.length}`);
  assert.equal(big.additions, 5000);
});

test('many files: total budget shares content fairly, then drops the smallest changes', async () => {
  const r = repo();
  r.write('README', 'x\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  for (let i = 0; i < 600; i++) {
    // Vary the size so "largest first" is meaningful.
    const lines = 20 + (i % 60);
    r.write(`pkg${i % 6}/f${i}.ts`, Array.from({ length: lines }, (_, j) => `export const v${j} = ${i * j};`).join('\n') + '\n');
  }
  r.git('add', '.');
  const git = new Git('git', r.dir);

  // Roomy budget: every file keeps some content.
  const roomy = 400000;
  const a = await collectChanges(git, { settings: { ...baseSettings, maxTotalDiffChars: roomy } });
  assert.equal(a.files.length, 600);
  assert.ok(a.files.reduce((s, f) => s + f.patch.length, 0) <= roomy);
  assert.ok(a.files.every((f) => f.patch.length > 0), 'every file keeps some content');

  // Tight budget: the fair share is below the useful minimum, so the largest
  // changes keep content and the rest become stats-only.
  const tight = 120000;
  const b = await collectChanges(git, { settings: { ...baseSettings, maxTotalDiffChars: tight } });
  assert.ok(b.files.reduce((s, f) => s + f.patch.length, 0) <= tight);
  const kept = b.files.filter((f) => f.patch.length > 0);
  const dropped = b.files.filter((f) => f.omitted === 'budget');
  assert.equal(kept.length + dropped.length, 600);
  assert.ok(kept.length >= 200, `kept ${kept.length}`);
  const minKeptChurn = Math.min(...kept.map((f) => f.additions ?? 0));
  const maxDroppedChurn = Math.max(...dropped.map((f) => f.additions ?? 0));
  assert.ok(minKeptChurn >= maxDroppedChurn, 'larger changes are kept first');
});

test('a type change prints two sections; neighbours keep their own diffs', async () => {
  const r = repo();
  r.write('x', 'regular file\n');
  r.write('y.txt', 'y1\n');
  r.write('z"q.txt', 'z1\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  rmSync(join(r.dir, 'x'));
  symlinkSync('y.txt', join(r.dir, 'x'));
  r.write('y.txt', 'y2\n');
  r.write('z"q.txt', 'z2\n');
  r.git('add', '-A');

  const cs = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  const byPath = new Map(cs.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('x')!.status, 'T');
  assert.match(byPath.get('x')!.patch, /120000/);
  assert.match(byPath.get('y.txt')!.patch, /\+y2/);
  assert.doesNotMatch(byPath.get('y.txt')!.patch, /120000/);
  assert.match(byPath.get('z"q.txt')!.patch, /\+z2/);
});

test('submodule changes and diff.submodule=log do not shift other diffs', async () => {
  const sub = repo();
  sub.write('s.txt', 's\n');
  sub.git('add', '.');
  sub.git('commit', '-qm', 's1');
  const r = repo();
  r.write('a.txt', 'a\n');
  r.write('é"q.txt', 'q1\n');
  r.git('add', '.');
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir, 'sub');
  r.git('commit', '-qm', 'init');
  sub.write('s.txt', 's2\n');
  sub.git('commit', '-qam', 's2');
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'pull', '-q'], { cwd: join(r.dir, 'sub') });
  r.write('é"q.txt', 'q2\n');
  r.git('config', 'diff.submodule', 'log');
  r.git('add', '-A');

  const cs = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  const byPath = new Map(cs.files.map((f) => [f.path, f]));
  assert.match(byPath.get('é"q.txt')!.patch, /\+q2/);
  assert.doesNotMatch(byPath.get('sub')!.patch, /q2/);
});

test('unmerged files in staged mode do not leak into other diffs', async () => {
  const r = repo();
  r.write('c.txt', 'base\n');
  r.write('d.txt', 'd\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  r.git('checkout', '-qb', 'other');
  r.write('c.txt', 'other\n');
  r.git('commit', '-qam', 'other');
  r.git('checkout', '-q', 'main');
  r.write('c.txt', 'mine\n');
  r.git('commit', '-qam', 'mine');
  try {
    r.git('merge', '-q', 'other');
  } catch {
    // expected conflict
  }
  r.write('d.txt', 'd2\n');
  r.write('e"x.txt', 'e\n');
  r.git('add', 'd.txt', 'e"x.txt');

  const cs = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  const byPath = new Map(cs.files.map((f) => [f.path, f]));
  assert.equal(cs.mode, 'staged');
  assert.doesNotMatch(byPath.get('d.txt')!.patch, /Unmerged/);
  assert.match(byPath.get('d.txt')!.patch, /\+d2/);
  assert.match(byPath.get('e"x.txt')!.patch, /\+e/);
});

test('unborn SHA-256 repository with only untracked files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-test-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q', '--object-format=sha256'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  const cs = await collectChanges(new Git('git', dir), { settings: baseSettings });
  assert.deepEqual(cs.files.map((f) => f.path), ['a.txt']);
});

test('a file named HEAD does not confuse the diff', async () => {
  const r = repo();
  r.write('HEAD', 'h\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  r.write('HEAD', 'h2\n');
  const cs = await collectChanges(new Git('git', r.dir), { settings: baseSettings });
  assert.match(cs.files[0].patch, /\+h2/);
});
