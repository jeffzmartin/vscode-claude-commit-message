import { ChildProcess, spawn } from 'child_process';
import { existsSync, promises as fs, statSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CancelledError, Logger, throwIfAborted } from './types';

export interface ClaudeRequest {
  systemPrompt: string;
  prompt: string;
  model?: string;
  /** Model the CLI switches to when `model` is busy or unavailable. */
  fallbackModel?: string;
  effort?: string;
  signal?: AbortSignal;
}

export interface ClaudeResponse {
  text: string;
  costUsd?: number;
  durationMs?: number;
  /** Prompt tokens, cached or not, as reported by the CLI. */
  inputTokens?: number;
  outputTokens?: number;
  /** Model id that wrote the reply (the CLI may also make small side calls on other models). */
  model?: string;
  /** Context window of `model` in tokens, as the CLI reports it. */
  contextWindow?: number;
}

export type ClaudeErrorCode = 'not-signed-in' | 'rate-limited' | 'context-too-long' | 'timeout' | 'not-found';

export interface ClaudeCliOptions {
  binary: string;
  safeMode: boolean;
  extraArgs: string[];
  timeoutMs: number;
  log?: Logger;
}

export class ClaudeError extends Error {
  constructor(
    message: string,
    readonly details?: string,
    readonly code?: ClaudeErrorCode,
  ) {
    super(message);
    this.name = 'ClaudeError';
  }
}

/** Optional flags that older CLI versions may not understand; dropped and retried if rejected. */
const OPTIONAL_FLAGS = new Set([
  '--safe-mode',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--effort',
  '--fallback-model',
]);
const FLAGS_WITH_VALUE = new Set(['--effort', '--fallback-model']);

/**
 * Runs the Claude Code CLI in print mode. The CLI handles authentication
 * itself (claude.ai sign-in from the CLI or Desktop app, or whatever the
 * user has configured), so this extension never touches credentials.
 */
export class ClaudeCli {
  private readonly unsupported = new Set<string>();

  constructor(private readonly opts: ClaudeCliOptions) {}

  get binary(): string {
    return this.opts.binary;
  }

  async run(req: ClaudeRequest): Promise<ClaudeResponse> {
    for (let attempt = 0; attempt < OPTIONAL_FLAGS.size + 1; attempt++) {
      try {
        return await this.runOnce(req);
      } catch (e) {
        const flag = e instanceof ClaudeError ? unknownOptionIn(e.details ?? '') : undefined;
        if (flag && OPTIONAL_FLAGS.has(flag) && !this.unsupported.has(flag)) {
          this.opts.log?.warn(`This Claude CLI does not support ${flag}; retrying without it.`);
          this.unsupported.add(flag);
          continue;
        }
        throw e;
      }
    }
    throw new ClaudeError('Claude CLI rejected its arguments.');
  }

  buildArgs(req: ClaudeRequest, systemPromptFile: string): string[] {
    const args = [
      '-p',
      '--output-format',
      'json',
      // No tools: the model only reads the prompt and writes text.
      '--tools',
      '',
      // Do not start the user's MCP servers (slow, and not needed).
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
      // Passed as a file so long, multi-line prompts survive any shell quoting.
      '--system-prompt-file',
      systemPromptFile,
    ];
    if (this.opts.safeMode) {
      args.push('--safe-mode');
    }
    if (req.model) {
      args.push('--model', req.model);
    }
    // The CLI refuses a fallback that is the same as the main model.
    if (req.fallbackModel && req.fallbackModel !== req.model) {
      args.push('--fallback-model', req.fallbackModel);
    }
    if (req.effort) {
      args.push('--effort', req.effort);
    }
    args.push(...this.opts.extraArgs);
    return stripFlags(args, this.unsupported);
  }

  private async runOnce(req: ClaudeRequest): Promise<ClaudeResponse> {
    throwIfAborted(req.signal);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-commit-'));
    try {
      const systemPromptFile = path.join(dir, 'system-prompt.txt');
      await fs.writeFile(systemPromptFile, req.systemPrompt, { encoding: 'utf8', mode: 0o600 });
      return await this.spawnCli(req, this.buildArgs(req, systemPromptFile));
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private spawnCli(req: ClaudeRequest, args: string[]): Promise<ClaudeResponse> {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const isScript = /\.(cmd|bat)$/i.test(this.opts.binary);
      const child = spawn(isScript ? quoteForCmd(this.opts.binary) : this.opts.binary, isScript ? args.map(quoteForCmd) : args, {
        // A neutral directory, so no project CLAUDE.md or settings are picked up.
        cwd: os.tmpdir(),
        env: claudeEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: isScript,
        windowsHide: true,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      let settled = false;
      const settle = (fn: () => void) => {
        if (!settled) {
          settled = true;
          cleanup();
          fn();
        }
      };
      // Stop the CLI and settle now, without waiting for 'close': a grandchild
      // process can keep the pipes open after the direct child is gone.
      const stop = (error: Error) => {
        killTree(child);
        settle(() => reject(error));
      };
      const onAbort = () => stop(new CancelledError());
      const timer = setTimeout(() => {
        timedOut = true;
        stop(
          new ClaudeError(
            `Claude CLI timed out after ${Math.round(this.opts.timeoutMs / 1000)}s. ` +
              'Raise claudeCommitMessage.timeoutSeconds if large changesets need longer.',
            undefined,
            'timeout',
          ),
        );
      }, this.opts.timeoutMs);
      req.signal?.addEventListener('abort', onAbort, { once: true });
      function cleanup() {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      }

      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (e: NodeJS.ErrnoException) => {
        settle(() => reject(
          e.code === 'ENOENT'
            ? new ClaudeError(`Claude CLI not found at ${this.opts.binary}.`, undefined, 'not-found')
            : new ClaudeError(`Could not start Claude CLI: ${e.message}`),
        ));
      });
      child.on('close', (code) => {
        if (settled || timedOut) {
          return;
        }
        if (req.signal?.aborted) {
          settle(() => reject(new CancelledError()));
          return;
        }
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8').trim();
        const parsed = parseResult(stdout);
        if (parsed && !parsed.is_error && typeof parsed.result === 'string') {
          const text = parsed.result;
          settle(() => resolve({ text, durationMs: Date.now() - started, ...usageOf(parsed) }));
          return;
        }
        const detail = [parsed?.result, stderr].filter(Boolean).join('\n') || stdout.trim();
        const failure = describeFailure(detail, code);
        settle(() => reject(new ClaudeError(failure.message, detail, failure.code)));
      });

      child.stdin.on('error', () => undefined); // The process may exit before reading everything.
      child.stdin.end(req.prompt, 'utf8');
    });
  }
}

interface UsageJson {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface ResultJson {
  type?: string;
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  usage?: UsageJson;
  modelUsage?: Record<string, unknown>;
}

/**
 * Cost, token counts and the answering model from the CLI's result object;
 * every field is optional. `modelUsage` maps model ids to per-model usage,
 * which can include small side calls the CLI makes on another model, so the
 * model that read the most input (the system prompt and the diff) is taken as
 * the one that wrote the reply. Output size is no guide: a reply can be a
 * single word.
 */
export function usageOf(r: ResultJson): Omit<ClaudeResponse, 'text' | 'durationMs'> {
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const u = r.usage && typeof r.usage === 'object' ? r.usage : undefined;
  const input = u
    ? num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens)
    : undefined;
  let model: string | undefined;
  let contextWindow: number | undefined;
  let most = -1;
  if (r.modelUsage && typeof r.modelUsage === 'object' && !Array.isArray(r.modelUsage)) {
    for (const [id, raw] of Object.entries(r.modelUsage)) {
      const m =
        raw && typeof raw === 'object'
          ? (raw as { inputTokens?: unknown; cacheReadInputTokens?: unknown; cacheCreationInputTokens?: unknown; contextWindow?: unknown })
          : {};
      const read = num(m.inputTokens) + num(m.cacheReadInputTokens) + num(m.cacheCreationInputTokens);
      if (read > most) {
        most = read;
        model = id;
        contextWindow = num(m.contextWindow) || undefined;
      }
    }
  }
  return {
    costUsd: typeof r.total_cost_usd === 'number' ? r.total_cost_usd : undefined,
    inputTokens: input || undefined,
    outputTokens: u ? num(u.output_tokens) || undefined : undefined,
    model,
    contextWindow,
  };
}

/** The CLI prints one JSON object; tolerate stray lines before it. */
export function parseResult(stdout: string): ResultJson | undefined {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split('\n').reverse().filter((l) => l.trim().startsWith('{'))];
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj as ResultJson;
      }
    } catch {
      // try next
    }
  }
  return undefined;
}

export function describeFailure(detail: string, code: number | null): { message: string; code?: ClaudeErrorCode } {
  const d = detail.toLowerCase();
  // Checked first: an overlong prompt error can mention tokens or limits too.
  if (/prompt is too long|context (window|length)|too many (input )?tokens|exceeds? .*context|input length .* exceed/.test(d)) {
    return {
      message:
        'The request was too large for the model\'s context window. Lower claudeCommitMessage.contextWindow or claudeCommitMessage.singlePassMaxChars.',
      code: 'context-too-long',
    };
  }
  if (/not logged in|login|authenticat|oauth|invalid api key|401/.test(d)) {
    return {
      message: 'Claude CLI is not signed in. Run `claude` in a terminal and sign in (or sign in to Claude Desktop), then try again.',
      code: 'not-signed-in',
    };
  }
  if (/rate limit|usage limit|429|overloaded|529/.test(d)) {
    return { message: `Claude is rate limited or overloaded: ${firstLine(detail)}`, code: 'rate-limited' };
  }
  return { message: `Claude CLI failed${code !== null ? ` (exit ${code})` : ''}: ${firstLine(detail) || 'no output'}` };
}

function firstLine(s: string): string {
  const line = s.split('\n').find((l) => l.trim()) ?? '';
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

function unknownOptionIn(detail: string): string | undefined {
  const m = /unknown option '?(--[\w-]+)/i.exec(detail);
  return m?.[1];
}

function stripFlags(args: string[], drop: Set<string>): string[] {
  if (drop.size === 0) {
    return args;
  }
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (drop.has(args[i])) {
      if (FLAGS_WITH_VALUE.has(args[i])) {
        i++;
      }
      continue;
    }
    result.push(args[i]);
  }
  return result;
}

/** Terminate the process and its children (on Windows a .cmd shim runs node as a grandchild). */
function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () =>
      child.kill(),
    );
    return;
  }
  child.kill('SIGTERM');
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }, 3000).unref();
}

function quoteForCmd(arg: string): string {
  if (arg === '') {
    return '""';
  }
  if (!/[\s"&|<>^%]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // If VS Code itself was started from inside a Claude Code session, these
  // would make the child think it is nested.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  // VS Code's extension host is Electron running as Node; do not leak that.
  delete env.ELECTRON_RUN_AS_NODE;
  env.PATH = [env.PATH ?? '', ...extraBinDirs()].filter(Boolean).join(path.delimiter);
  return env;
}

/** Directories where the CLI (and node, for npm installs) commonly live but which a GUI-launched VS Code may not have on PATH. */
export function extraBinDirs(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    return [
      path.join(home, '.local', 'bin'),
      path.join(appData, 'npm'),
      path.join(localAppData, 'Programs', 'claude'),
      path.join(home, '.bun', 'bin'),
    ];
  }
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, 'bin'),
  ];
}

export interface LocateOptions {
  /** Explicit path from settings; used as-is when set. */
  configuredPath?: string;
  /** Extension install directories to check for a bundled CLI (e.g. the Claude Code VS Code extension). */
  bundledExtensionDirs?: string[];
  /** Folders that hold installed VS Code extensions, scanned for anthropic.claude-code-*. */
  extensionRoots?: string[];
}

export interface LocatedBinary {
  path: string;
  source: string;
}

/**
 * Find a Claude Code CLI to run, in order:
 * the configured path, PATH and common install folders, the CLI bundled with
 * the Claude Code VS Code extension, then the one bundled with Claude Desktop.
 */
export async function locateClaude(opts: LocateOptions = {}): Promise<LocatedBinary | undefined> {
  if (opts.configuredPath) {
    const p = expandHome(opts.configuredPath);
    return isExecutable(p) ? { path: p, source: 'setting claudeCommitMessage.claudePath' } : undefined;
  }

  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), ...extraBinDirs()].filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isExecutable(p)) {
        return { path: p, source: 'PATH' };
      }
    }
  }

  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const extensionDirs = [...(opts.bundledExtensionDirs ?? [])];
  for (const root of opts.extensionRoots ?? []) {
    extensionDirs.push(...(await listVersionedDirs(root, 'anthropic.claude-code-')));
  }
  for (const dir of extensionDirs) {
    const p = path.join(dir, 'resources', 'native-binary', exe);
    if (isExecutable(p)) {
      return { path: p, source: 'Claude Code VS Code extension' };
    }
  }

  for (const p of await desktopCandidates()) {
    if (isExecutable(p)) {
      return { path: p, source: 'Claude Desktop' };
    }
  }
  return undefined;
}

async function desktopCandidates(): Promise<string[]> {
  const home = os.homedir();
  let base: string;
  if (process.platform === 'darwin') {
    base = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
  } else if (process.platform === 'win32') {
    base = path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude-code');
  } else {
    base = path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Claude', 'claude-code');
  }
  const result: string[] = [];
  for (const versionDir of await listVersionedDirs(base, '')) {
    // Layout: <version>/<build>/claude.app/Contents/MacOS/claude on macOS,
    // and a plain claude(.exe) somewhere below the version folder elsewhere.
    result.push(...(await findFiles(versionDir, process.platform === 'win32' ? 'claude.exe' : 'claude', 5)));
  }
  return result;
}

/** Subdirectories starting with `prefix`, newest version first. */
async function listVersionedDirs(root: string, prefix: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.startsWith(prefix) && /\d/.test(e))
    .sort((a, b) => compareVersions(b.slice(prefix.length), a.slice(prefix.length)))
    .map((e) => path.join(root, e));
}

async function findFiles(dir: string, name: string, depth: number): Promise<string[]> {
  if (depth < 0) {
    return [];
  }
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) {
      found.push(p);
    } else if (e.isDirectory()) {
      found.push(...(await findFiles(p, name, depth - 1)));
    }
  }
  return found;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => parseInt(x, 10));
  const pb = b.split(/[.-]/).map((x) => parseInt(x, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isNaN(pa[i]) ? -1 : (pa[i] ?? -1);
    const y = Number.isNaN(pb[i]) ? -1 : (pb[i] ?? -1);
    if (x !== y) {
      return x - y;
    }
  }
  return 0;
}

function expandHome(p: string): string {
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function isExecutable(p: string): boolean {
  try {
    if (!existsSync(p)) {
      return false;
    }
    const st = statSync(p);
    if (!st.isFile()) {
      return false;
    }
    // On Unix, require an execute bit; on Windows existence is enough.
    return process.platform === 'win32' || (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}
