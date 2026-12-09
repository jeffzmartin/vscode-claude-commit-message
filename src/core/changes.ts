import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { estimatePatchChars, truncatePatch, waterFillCap } from './budget';
import { Git, PatchSplitter, parseNameStatusZ, parseNumstatZ, sectionPaths } from './git';
import { GlobSet } from './glob';
import { CancelledError, ChangeMode, ChangeStatus, Changeset, FileChange, Logger, Settings, throwIfAborted } from './types';

/** Untracked files larger than this are listed without content. */
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;
/** Above this many untracked files, extra ones are listed without reading them. */
const MAX_UNTRACKED_READS = 2000;
/** Diffs smaller than this are never truncated by the total budget. */
const MIN_FILE_SHARE = 400;

export interface CollectOptions {
  settings: Settings;
  signal?: AbortSignal;
  log?: Logger;
}

export async function hasHead(git: Git, signal?: AbortSignal): Promise<boolean> {
  const r = await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { okCodes: [0, 1, 128], signal });
  return r.code === 0;
}

export async function hasStagedChanges(git: Git, signal?: AbortSignal): Promise<boolean> {
  const r = await git.run(['diff', '--cached', '--quiet', '--no-ext-diff'], { okCodes: [0, 1], signal });
  return r.code === 1;
}

/**
 * Collect the changes a commit would include: the staged changes if any exist,
 * otherwise every change in the working tree (plus untracked files if enabled).
 */
export async function collectChanges(git: Git, opts: CollectOptions): Promise<Changeset> {
  const { settings, signal, log } = opts;
  const [staged, headExists] = await Promise.all([hasStagedChanges(git, signal), hasHead(git, signal)]);
  const mode: ChangeMode = staged ? 'staged' : 'all';

  // Arguments selecting what to diff. With no commits and nothing staged the
  // index is empty, so there are no tracked changes: only untracked files.
  const diffTracked = staged || headExists;
  const target = staged ? ['--cached'] : ['HEAD'];
  const common = ['--no-ext-diff', '--no-textconv', '--no-relative', '--submodule=short', '-M', ...target, '--'];
  const empty = Promise.resolve({ stdout: '', code: 0 });

  const [nameStatusOut, numstatOut, untrackedOut] = await Promise.all([
    diffTracked ? git.run(['diff', '--name-status', '-z', ...common], { signal }) : empty,
    diffTracked ? git.run(['diff', '--numstat', '-z', ...common], { signal }) : empty,
    !staged && settings.includeUntracked
      ? git.run(['ls-files', '--others', '--exclude-standard', '-z'], { signal })
      : empty,
  ]);

  const numstat = new Map(parseNumstatZ(numstatOut.stdout).map((e) => [e.path, e]));
  const tracked: FileChange[] = parseNameStatusZ(nameStatusOut.stdout).map((e) => {
    const stats = numstat.get(e.path);
    return {
      path: e.path,
      oldPath: e.oldPath,
      status: normalizeStatus(e.status),
      additions: stats?.additions,
      deletions: stats?.deletions,
      binary: stats?.binary ?? false,
      patch: '',
      truncated: false,
    };
  });
  const untrackedPaths = untrackedOut.stdout.split('\0').filter(Boolean);
  const untracked: FileChange[] = untrackedPaths.map((p) => ({
    path: p,
    status: '?',
    binary: false,
    patch: '',
    truncated: false,
  }));

  // Path order keeps related files together when chunking large changesets.
  const all = [...tracked, ...untracked].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (all.length === 0) {
    return { mode, files: [], untrackedCount: 0, initial: !headExists };
  }

  // Decide which files have content worth sending.
  const excluded = new GlobSet(settings.excludeContentPatterns);
  const generated = await generatedFiles(git, all.map((f) => f.path), staged, signal, log);
  for (const f of all) {
    if (f.binary) {
      f.omitted = 'binary';
    } else if (generated.has(f.path)) {
      f.omitted = 'generated';
    } else if (excluded.matches(f.path)) {
      f.omitted = 'excluded-pattern';
    }
  }

  // Deleted files: the removed content matters little; keep a short excerpt only.
  const capPerFile = (f: FileChange) =>
    f.status === 'D' ? Math.min(settings.maxFileDiffChars, 1500) : settings.maxFileDiffChars;

  // First pass: estimate sizes from line counts and pick a per-file cap that
  // keeps memory bounded while streaming.
  const estimates = tracked
    .filter((f) => !f.omitted)
    .map((f) => Math.min(capPerFile(f), estimatePatchChars(f.additions, f.deletions, settings.contextLines)));
  const estCap = waterFillCap(estimates, settings.maxTotalDiffChars);
  const streamCap = (f: FileChange) =>
    Math.min(capPerFile(f), Number.isFinite(estCap) ? Math.max(estCap * 2, MIN_FILE_SHARE * 2) : Infinity);

  if (tracked.some((f) => !f.omitted)) {
    await readTrackedPatches(git, tracked, common, settings, streamCap, signal, log);
  }
  if (untracked.length > 0) {
    await readUntracked(git.cwd, untracked, settings, signal, log);
  }

  applyTotalBudget(all, settings.maxTotalDiffChars);
  return { mode, files: all, untrackedCount: untracked.length, initial: !headExists };
}

function normalizeStatus(s: string): ChangeStatus {
  const c = s[0];
  return 'AMDRCTU'.includes(c) ? (c as ChangeStatus) : 'X';
}

/** Files marked linguist-generated in .gitattributes. */
export async function generatedFiles(
  git: Git,
  paths: string[],
  staged: boolean,
  signal?: AbortSignal,
  log?: Logger,
): Promise<Set<string>> {
  const result = new Set<string>();
  if (paths.length === 0) {
    return result;
  }
  try {
    // In staged mode, read .gitattributes from the index, which is what is being committed.
    const args = ['check-attr', '-z', '--stdin', ...(staged ? ['--cached'] : []), 'linguist-generated'];
    const out = await runWithInput(git, args, paths.join('\0') + '\0', signal);
    const t = out.split('\0');
    for (let i = 0; i + 2 < t.length; i += 3) {
      const value = t[i + 2];
      if (value === 'set' || value === 'true') {
        result.add(t[i]);
      }
    }
  } catch (e) {
    // Cancellation is not a detection failure: let it reach the caller.
    if (e instanceof CancelledError || signal?.aborted) {
      throw e instanceof CancelledError ? e : new CancelledError();
    }
    // Not critical: fall back to the configured patterns.
    log?.warn(
      `linguist-generated detection failed; using only excludeContentPatterns: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return result;
}

export function runWithInput(git: Git, args: string[], input: string, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(git.gitPath, ['-c', 'core.quotePath=false', ...args], {
      cwd: git.cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        // Killed by the abort above: report cancellation, not a git failure.
        reject(new CancelledError());
        return;
      }
      if (code === 0) {
        resolve(Buffer.concat(out).toString('utf8'));
      } else {
        const msg = Buffer.concat(err).toString('utf8').trim();
        reject(new Error(`git ${args[0]} failed (exit ${code ?? -1})${msg ? `: ${msg}` : ''}`));
      }
    });
    // Deliberate: git may exit (failure, abort) before reading all of stdin,
    // and the resulting EPIPE is reported through 'close' instead.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

async function readTrackedPatches(
  git: Git,
  files: FileChange[],
  common: string[],
  settings: Settings,
  streamCap: (f: FileChange) => number,
  signal: AbortSignal | undefined,
  log: Logger | undefined,
): Promise<void> {
  // Map each section to its file by the path in its header. git can print
  // more than one section for a file (a type change prints a delete and an
  // add), so sections for the same file are joined. Nothing is matched by
  // position: a section that names no known file is dropped.
  const byPath = new Map<string, number>();
  files.forEach((f, i) => byPath.set(f.path, i));
  const byHeader = new Map<string, number>();
  files.forEach((f, i) => byHeader.set(`diff --git a/${f.oldPath ?? f.path} b/${f.path}`, i));
  const sectionToFile: number[] = [];
  const resolveFile = (header: string, index: number): number => {
    let fileIdx = byHeader.get(header);
    if (fileIdx === undefined) {
      fileIdx = sectionPaths(header)
        .map((p) => byPath.get(p))
        .find((i) => i !== undefined);
    }
    sectionToFile[index] = fileIdx ?? -1;
    return fileIdx ?? -1;
  };

  // Per-file caps apply to each file's sections combined. Repeat sections are
  // rare, so only those pay for a scan.
  const seen = new Set<number>();
  const usedBy = (fileIdx: number) => {
    if (!seen.has(fileIdx)) {
      seen.add(fileIdx);
      return 0;
    }
    return splitter.sections.reduce((sum, sec, i) => (sectionToFile[i] === fileIdx ? sum + sec.text.length : sum), 0);
  };
  const splitter: PatchSplitter = new PatchSplitter(
    (header, index) => {
      const fileIdx = resolveFile(header, index);
      if (fileIdx < 0) {
        log?.warn(`Unmatched diff section: ${header}`);
        return 0;
      }
      const f = files[fileIdx];
      return f.omitted ? 0 : Math.max(0, streamCap(f) - usedBy(fileIdx));
    },
    // Safety valve for memory (the exact budget is applied afterwards): room
    // for 3x the budget plus a minimal share per file.
    settings.maxTotalDiffChars * 3 + files.length * MIN_FILE_SHARE * 2,
  );

  await git.stream(
    [
      'diff',
      `-U${settings.contextLines}`,
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--no-color',
      ...common,
    ],
    (text) => {
      splitter.push(text);
    },
    { signal },
  );
  const sections = splitter.end();
  throwIfAborted(signal);

  sections.forEach((s, i) => {
    const fileIdx = sectionToFile[i];
    if (fileIdx === undefined || fileIdx < 0) {
      return;
    }
    const f = files[fileIdx];
    if (f.omitted) {
      return;
    }
    if (/^Binary files .* differ$/m.test(s.text) || /^GIT binary patch$/m.test(s.text)) {
      f.binary = true;
      f.omitted = 'binary';
      f.patch = '';
      return;
    }
    if (!s.text && s.truncated) {
      // Nothing could be kept for this section (memory safety valve).
      if (!f.patch) {
        f.omitted = 'budget';
      }
      return;
    }
    f.patch += s.text;
    if (s.truncated) {
      f.truncated = true;
      f.patch += `... [diff truncated: ${s.droppedLines} more line(s) not shown]\n`;
    }
  });

  for (const f of files) {
    if (!f.omitted && !f.patch) {
      // Mode-only changes and the like have a header but no hunks; anything
      // else missing means the section could not be matched.
      f.omitted = f.additions === 0 && f.deletions === 0 ? undefined : 'unavailable';
      if (f.omitted) {
        log?.warn(`No diff section matched for ${f.path}`);
      }
    }
  }
}

async function readUntracked(
  root: string,
  files: FileChange[],
  settings: Settings,
  signal: AbortSignal | undefined,
  log: Logger | undefined,
): Promise<void> {
  const excluded = (f: FileChange) => f.omitted !== undefined;
  let reads = 0;
  const queue = files.filter((f) => !excluded(f));
  const workers = Array.from({ length: 8 }, async () => {
    for (;;) {
      throwIfAborted(signal);
      const f = queue.shift();
      if (!f) {
        return;
      }
      if (reads >= MAX_UNTRACKED_READS) {
        f.omitted = 'budget';
        continue;
      }
      reads++;
      await readOneUntracked(root, f, settings).catch((e) => {
        f.omitted = 'unavailable';
        log?.warn(`Could not read untracked file ${f.path}: ${e instanceof Error ? e.message : e}`);
      });
    }
  });
  await Promise.all(workers);
}

async function readOneUntracked(root: string, f: FileChange, settings: Settings): Promise<void> {
  const abs = path.join(root, f.path);
  const stat = await fs.lstat(abs);
  if (stat.isSymbolicLink()) {
    const target = await fs.readlink(abs);
    f.additions = 1;
    f.deletions = 0;
    f.patch = `diff --git a/${f.path} b/${f.path}\nnew file (untracked symlink)\n+${target}\n`;
    return;
  }
  if (!stat.isFile()) {
    f.omitted = 'unavailable';
    return;
  }
  if (stat.size > MAX_UNTRACKED_BYTES) {
    f.omitted = 'too-large';
    return;
  }
  const buf = await fs.readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) {
    f.binary = true;
    f.omitted = 'binary';
    return;
  }
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  f.additions = lines.length;
  f.deletions = 0;
  const header = `diff --git a/${f.path} b/${f.path}\nnew file (untracked)\n--- /dev/null\n+++ b/${f.path}\n@@ -0,0 +1,${lines.length} @@\n`;
  const body = lines.map((l) => `+${l}\n`).join('');
  const { text: patch, truncated } = truncatePatch(header + body, settings.maxFileDiffChars);
  f.patch = patch;
  f.truncated = truncated;
}

/** Shrink patches fairly so their total fits the budget; never drop a file entirely if avoidable. */
export function applyTotalBudget(files: FileChange[], budget: number): void {
  const withContent = files.filter((f) => !f.omitted && f.patch.length > 0);
  const cap = waterFillCap(
    withContent.map((f) => f.patch.length),
    budget,
  );
  if (!Number.isFinite(cap)) {
    return;
  }
  const effectiveCap = Math.max(cap, MIN_FILE_SHARE);
  // Largest changes first, so if even the minimum share overflows the budget,
  // the least significant files are the ones reduced to stats only.
  const ordered = [...withContent].sort(
    (a, b) => (b.additions ?? 0) + (b.deletions ?? 0) - ((a.additions ?? 0) + (a.deletions ?? 0)),
  );
  let used = 0;
  for (const f of ordered) {
    const share = Math.min(f.patch.length, effectiveCap);
    if (used + share > budget) {
      f.patch = '';
      f.omitted = 'budget';
      continue;
    }
    if (f.patch.length > share) {
      const t = truncatePatch(f.patch, share);
      f.patch = t.text;
      f.truncated = true;
    }
    used += f.patch.length;
  }
}
