import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { CancelledError, throwIfAborted } from './types';

export interface GitRunOptions {
  /** Exit codes treated as success (default [0]). */
  okCodes?: number[];
  signal?: AbortSignal;
}

export interface GitRunResult {
  stdout: string;
  code: number;
}

/**
 * Settings forced on every git call so user configuration cannot change the
 * output format we parse.
 */
const BASE_ARGS = ['-c', 'core.quotePath=false', '-c', 'color.ui=never', '-c', 'diff.noprefix=false'];

export class Git {
  constructor(
    readonly gitPath: string,
    readonly cwd: string,
  ) {}

  private spawnGit(args: string[]) {
    return spawn(this.gitPath, [...BASE_ARGS, ...args], {
      cwd: this.cwd,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_PAGER: 'cat',
        PAGER: 'cat',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  /** Run git and collect stdout. Rejects on unexpected exit codes. */
  run(args: string[], opts: GitRunOptions = {}): Promise<GitRunResult> {
    throwIfAborted(opts.signal);
    const okCodes = opts.okCodes ?? [0];
    return new Promise((resolve, reject) => {
      const child = this.spawnGit(args);
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const onAbort = () => child.kill();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (e) => {
        opts.signal?.removeEventListener('abort', onAbort);
        reject(e);
      });
      child.on('close', (code) => {
        opts.signal?.removeEventListener('abort', onAbort);
        if (opts.signal?.aborted) {
          reject(new CancelledError());
          return;
        }
        const c = code ?? -1;
        if (!okCodes.includes(c)) {
          const msg = Buffer.concat(err).toString('utf8').trim();
          reject(new Error(`git ${args.join(' ')} failed (exit ${c}): ${msg}`));
          return;
        }
        resolve({ stdout: Buffer.concat(out).toString('utf8'), code: c });
      });
    });
  }

  /**
   * Run git and pass stdout to `onText` piece by piece, so very large output
   * (such as a full patch) is never held in memory at once.
   */
  stream(args: string[], onText: (text: string) => void, opts: GitRunOptions = {}): Promise<void> {
    throwIfAborted(opts.signal);
    const okCodes = opts.okCodes ?? [0];
    return new Promise((resolve, reject) => {
      const child = this.spawnGit(args);
      const decoder = new StringDecoder('utf8');
      const err: Buffer[] = [];
      let callbackError: unknown;
      const onAbort = () => child.kill();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => {
        if (callbackError) {
          return;
        }
        try {
          onText(decoder.write(d));
        } catch (e) {
          callbackError = e;
          child.kill();
        }
      });
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (e) => {
        opts.signal?.removeEventListener('abort', onAbort);
        reject(e);
      });
      child.on('close', (code) => {
        opts.signal?.removeEventListener('abort', onAbort);
        if (opts.signal?.aborted) {
          reject(new CancelledError());
          return;
        }
        if (callbackError) {
          reject(callbackError);
          return;
        }
        const tail = decoder.end();
        if (tail) {
          // Inside the 'close' handler a throw would escape as an uncaught
          // exception in the extension host; reject the promise instead.
          try {
            onText(tail);
          } catch (e) {
            reject(e);
            return;
          }
        }
        const c = code ?? -1;
        if (!okCodes.includes(c)) {
          const msg = Buffer.concat(err).toString('utf8').trim();
          reject(new Error(`git ${args.join(' ')} failed (exit ${c}): ${msg}`));
          return;
        }
        resolve();
      });
    });
  }
}

export interface NameStatusEntry {
  status: string;
  path: string;
  oldPath?: string;
}

/** Parse `git diff --name-status -z` output. */
export function parseNameStatusZ(out: string): NameStatusEntry[] {
  const tokens = out.split('\0');
  const result: NameStatusEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (!status) {
      i++;
      continue;
    }
    const letter = status[0];
    if (letter === 'R' || letter === 'C') {
      result.push({ status, oldPath: tokens[i + 1], path: tokens[i + 2] });
      i += 3;
    } else {
      result.push({ status, path: tokens[i + 1] });
      i += 2;
    }
  }
  return result;
}

export interface NumstatEntry {
  path: string;
  oldPath?: string;
  additions?: number;
  deletions?: number;
  binary: boolean;
}

/** Parse `git diff --numstat -z` output. */
export function parseNumstatZ(out: string): NumstatEntry[] {
  const tokens = out.split('\0');
  const result: NumstatEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t) {
      i++;
      continue;
    }
    const firstTab = t.indexOf('\t');
    const secondTab = t.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) {
      i++;
      continue;
    }
    const add = t.slice(0, firstTab);
    const del = t.slice(firstTab + 1, secondTab);
    const rest = t.slice(secondTab + 1);
    const binary = add === '-' && del === '-';
    const additions = binary ? undefined : Number(add);
    const deletions = binary ? undefined : Number(del);
    if (rest === '') {
      // Rename or copy: old and new paths follow as separate tokens.
      result.push({ oldPath: tokens[i + 1], path: tokens[i + 2], additions, deletions, binary });
      i += 3;
    } else {
      result.push({ path: rest, additions, deletions, binary });
      i += 1;
    }
  }
  return result;
}

export interface PatchSection {
  header: string;
  text: string;
  truncated: boolean;
  droppedLines: number;
}

/** Lines that start a new per-file section in `git diff` output. */
const SECTION_HEADER = /^(?:diff --(?:git|cc|combined) |\* Unmerged path )/;
/** Partial lines longer than this are flushed to the section without waiting for the newline. */
const MAX_PENDING_LINE = 64 * 1024;

/**
 * Splits a streamed multi-file unified diff into per-file sections, keeping at
 * most `capFor(header, index)` characters of each, so memory stays bounded
 * however large the diff is.
 */
export class PatchSplitter {
  readonly sections: PatchSection[] = [];
  private current?: PatchSection;
  private currentCap = 0;
  private pending = '';
  private pendingIsContinuation = false;

  private totalStored = 0;

  /**
   * @param capFor  maximum characters kept for the section with this header
   * @param totalLimit  safety valve: stop keeping text once this many characters are held overall
   */
  constructor(
    private readonly capFor: (header: string, index: number) => number,
    private readonly totalLimit = Infinity,
  ) {}

  push(text: string): void {
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl === -1) {
        this.pending += text.slice(start);
        if (this.pending.length > MAX_PENDING_LINE) {
          this.append(this.pending, false);
          this.pending = '';
          this.pendingIsContinuation = true;
        }
        return;
      }
      const line = this.pending + text.slice(start, nl);
      this.pending = '';
      this.consumeLine(line, this.pendingIsContinuation);
      this.pendingIsContinuation = false;
      start = nl + 1;
    }
  }

  end(): PatchSection[] {
    if (this.pending) {
      this.consumeLine(this.pending, this.pendingIsContinuation);
      this.pending = '';
    }
    return this.sections;
  }

  private consumeLine(line: string, isContinuation: boolean): void {
    if (!isContinuation && SECTION_HEADER.test(line)) {
      this.current = { header: line, text: '', truncated: false, droppedLines: 0 };
      this.currentCap = this.capFor(line, this.sections.length);
      this.sections.push(this.current);
    }
    this.append(line, true);
  }

  private append(fragment: string, endsLine: boolean): void {
    const section = this.current;
    if (!section) {
      return; // Output before the first header (should not happen).
    }
    if (section.truncated) {
      if (endsLine) {
        section.droppedLines++;
      }
      return;
    }
    const piece = endsLine ? `${fragment}\n` : fragment;
    const room = Math.min(this.currentCap - section.text.length, this.totalLimit - this.totalStored);
    if (piece.length <= room) {
      section.text += piece;
      this.totalStored += piece.length;
      return;
    }
    if (section.text && !section.text.endsWith('\n')) {
      // A long line was flushed in pieces; end it so later markers start on their own line.
      section.text += '\n';
    }
    // Keep whole lines only; mark the rest as dropped.
    section.truncated = true;
    if (endsLine) {
      section.droppedLines++;
    }
  }
}

/** Decode a C-style quoted path as git prints it (`"a/sp\\303\\251c\\"ial"`). */
export function unquoteCPath(quoted: string): string {
  if (!quoted.startsWith('"') || !quoted.endsWith('"') || quoted.length < 2) {
    return quoted;
  }
  const body = quoted.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '\\': 92, '"': 34 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const next = body[i + 1];
    if (next !== undefined && /[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (next !== undefined && next in simple) {
      bytes.push(simple[next]);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Read one path token (quoted or not) from the start of `s`; returns the path and the rest. */
function readPathToken(s: string): { token: string; rest: string } | undefined {
  if (s.startsWith('"')) {
    for (let i = 1; i < s.length; i++) {
      if (s[i] === '\\') {
        i++;
      } else if (s[i] === '"') {
        return { token: unquoteCPath(s.slice(0, i + 1)), rest: s.slice(i + 1).replace(/^ /, '') };
      }
    }
    return undefined;
  }
  return { token: s, rest: '' };
}

/**
 * The paths a section header names: the new-side path is what files are keyed by.
 * Returns candidates to try, most likely first (unquoted headers with spaces are ambiguous).
 */
export function sectionPaths(header: string): string[] {
  let m = /^\* Unmerged path (.*)$/.exec(header);
  if (m) {
    return [m[1]];
  }
  m = /^diff --(?:cc|combined) (.*)$/.exec(header);
  if (m) {
    return [readPathToken(m[1])?.token ?? m[1]];
  }
  m = /^diff --git (.*)$/.exec(header);
  if (!m) {
    return [];
  }
  const rest = m[1];
  if (rest.startsWith('"') || rest.endsWith('"')) {
    // At least one side is quoted.
    const a = readPathToken(rest);
    if (a && rest.startsWith('"')) {
      const b = readPathToken(a.rest);
      return b ? [b.token.replace(/^b\//, '')] : [];
    }
    const q = rest.lastIndexOf(' "');
    return q >= 0 ? [unquoteCPath(rest.slice(q + 1)).replace(/^b\//, '')] : [];
  }
  // Unquoted: "a/<old> b/<new>". If old == new the split is exact; otherwise try every " b/" split.
  const candidates: string[] = [];
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.slice(0, half).slice(2) === rest.slice(half + 1).slice(2)) {
    candidates.push(rest.slice(half + 1).slice(2));
  }
  let idx = rest.indexOf(' b/');
  while (idx >= 0) {
    candidates.push(rest.slice(idx + 3));
    idx = rest.indexOf(' b/', idx + 1);
  }
  return [...new Set(candidates)];
}
