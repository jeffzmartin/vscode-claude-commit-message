import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { collectChanges, generatedFiles, runWithInput } from '../src/core/changes';
import { Git } from '../src/core/git';
import { CancelledError, Logger } from '../src/core/types';
import { baseSettings } from './helpers';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-log-test-'));
  dirs.push(dir);
  return dir;
}

function repo(): { dir: string; git: (...args: string[]) => string; write: (p: string, c: string | Buffer) => void } {
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'main');
  const write = (p: string, c: string | Buffer) => writeFileSync(join(dir, p), c);
  return { dir, git, write };
}

function recordingLogger(): Logger & { warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  return { warnings, errors, info: () => undefined, warn: (m) => warnings.push(m), error: (m) => errors.push(m) };
}

/**
 * A git wrapper that fails `check-attr` with a message on stderr and passes
 * every other command to the real git. POSIX shell only.
 */
function gitFailingCheckAttr(): string {
  const script = join(tempDir(), 'git-wrapper.sh');
  writeFileSync(
    script,
    '#!/bin/sh\n' +
      'for a in "$@"; do\n' +
      '  if [ "$a" = check-attr ]; then echo "fatal: simulated check-attr failure" >&2; exit 128; fi\n' +
      'done\n' +
      'exec git "$@"\n',
  );
  chmodSync(script, 0o755);
  return script;
}

const posixOnly = { skip: process.platform === 'win32' ? 'uses a POSIX shell wrapper for git' : false };

test('runWithInput includes git stderr in its error', posixOnly, async () => {
  const r = repo();
  await assert.rejects(
    runWithInput(new Git(gitFailingCheckAttr(), r.dir), ['check-attr', '--stdin', 'linguist-generated'], 'a.txt\n'),
    /git check-attr failed \(exit 128\): fatal: simulated check-attr failure/,
  );
});

test('a failing linguist-generated check logs a warning and collection still succeeds', posixOnly, async () => {
  const r = repo();
  r.write('a.txt', 'one\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'init');
  r.write('a.txt', 'one changed\n');

  const log = recordingLogger();
  const cs = await collectChanges(new Git(gitFailingCheckAttr(), r.dir), { settings: baseSettings, log });
  assert.deepEqual(cs.files.map((f) => f.path), ['a.txt']);
  assert.match(cs.files[0].patch, /\+one changed/);
  assert.equal(log.warnings.length, 1);
  assert.match(log.warnings[0], /linguist-generated detection failed/);
  assert.match(log.warnings[0], /simulated check-attr failure/);
  // The diff content must not leak into the log.
  assert.doesNotMatch(log.warnings[0], /one changed/);
});

test('cancelling during linguist-generated detection surfaces as cancellation, not a warning', async () => {
  const r = repo();
  const abort = new AbortController();
  abort.abort();
  const log = recordingLogger();
  await assert.rejects(generatedFiles(new Git('git', r.dir), ['a.txt'], false, abort.signal, log), CancelledError);
  assert.deepEqual(log.warnings, []);
});

test('Git.stream rejects when onText throws on the final decoded tail', async () => {
  const r = repo();
  // Content ending in an incomplete UTF-8 sequence, so the decoder holds a
  // tail that is only passed to onText from the 'close' handler.
  r.write('partial.bin', Buffer.from([0x61, 0xe2, 0x82]));
  const blob = r.git('hash-object', '-w', 'partial.bin').trim();

  const seen: string[] = [];
  await assert.rejects(
    new Git('git', r.dir).stream(['cat-file', 'blob', blob], (text) => {
      seen.push(text);
      if (text.includes('�')) {
        throw new Error('boom on tail');
      }
    }),
    /boom on tail/,
  );
  assert.equal(seen.join(''), 'a�');
});
