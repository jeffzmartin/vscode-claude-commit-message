import { ChildProcess, spawn } from 'child_process';
import { existsSync, promises as fs, mkdtempSync, statSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { AvailableModel, parseModelList } from './models';
import { CancelledError, Logger, throwIfAborted } from './types';

export interface ClaudeRequest {
  systemPrompt: string;
  prompt: string;
  model?: string;
  /** Model the CLI switches to when `model` is busy or unavailable. */
  fallbackModel?: string;
  effort?: string;
  signal?: AbortSignal;
  /** Called with the reply written so far (the whole text, not the new piece) each time more arrives. */
  onText?: (textSoFar: string) => void;
  /**
   * A CLI process started ahead of time with `ClaudeCli.prepare`. It is used
   * instead of starting a new one if it was prepared with the same system
   * prompt and options and has not been used yet; otherwise it is ignored.
   */
  warm?: WarmCli;
}

/** Everything a CLI process is started with: the request without its prompt. */
export interface CliSpec {
  systemPrompt: string;
  model?: string;
  fallbackModel?: string;
  effort?: string;
}

/** A CLI process started before its prompt is known. */
export interface WarmCli {
  /** Stops the process if no request used it. Safe to call more than once. */
  dispose(): void;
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
  '--include-partial-messages',
  '--effort',
  '--fallback-model',
]);
const FLAGS_WITH_VALUE = new Set(['--effort', '--fallback-model']);
/** How long a process may take to exit by itself after its reply before it is stopped. */
const EXIT_GRACE_MS = 5000;
/** A prepared process that no request has used by then stops itself, in case its owner never disposes of it. */
const UNUSED_LIMIT_MS = 15 * 60 * 1000;

/**
 * Runs the Claude Code CLI in print mode. The CLI handles authentication
 * itself (claude.ai sign-in from the CLI or Desktop app, or whatever the
 * user has configured), so this extension never touches credentials.
 *
 * The prompt goes in as a stream-json message rather than as plain stdin, so
 * a process can be started before the prompt exists (see `prepare`) and does
 * its startup work while it waits. Replies stream back as they are written.
 */
export class ClaudeCli {
  private readonly unsupported = new Set<string>();

  constructor(private readonly opts: ClaudeCliOptions) {}

  get binary(): string {
    return this.opts.binary;
  }

  /**
   * Start a CLI process for a request whose prompt is not ready yet. Pass the
   * result as `warm` in that request; dispose of it when done either way.
   */
  prepare(spec: CliSpec): WarmCli {
    return this.start(spec);
  }

  async run(req: ClaudeRequest): Promise<ClaudeResponse> {
    let warm = this.claim(req);
    for (let attempt = 0; attempt < OPTIONAL_FLAGS.size + 2; attempt++) {
      if (req.signal?.aborted) {
        warm?.dispose();
        throw new CancelledError();
      }
      const proc = warm ?? this.start(req);
      const reused = proc === warm;
      warm = undefined;
      try {
        return await proc.send(req, this.opts.timeoutMs);
      } catch (e) {
        if (e instanceof CancelledError) {
          throw e;
        }
        const flag = e instanceof ClaudeError ? unknownOptionIn(e.details ?? '') : undefined;
        if (flag && OPTIONAL_FLAGS.has(flag) && !this.unsupported.has(flag)) {
          this.opts.log?.warn(`This Claude CLI does not support ${flag}; retrying without it.`);
          this.unsupported.add(flag);
          continue;
        }
        // A process started ahead of time may have ended while it waited.
        // Try once more with a new one, unless it answered or ran out of time.
        if (reused && !proc.answered && !(e instanceof ClaudeError && e.code === 'timeout')) {
          this.opts.log?.warn(`The Claude CLI started ahead of time ended without answering (${errorMessage(e)}); starting a new one.`);
          continue;
        }
        throw e;
      }
    }
    throw new ClaudeError('Claude CLI rejected its arguments.');
  }

  /**
   * The models this CLI offers to the signed-in account, as it lists them in
   * reply to an `initialize` control request (the list behind its /model
   * menu). Starts a process, asks, and stops it; no prompt is sent.
   */
  async listModels(timeoutMs = this.opts.timeoutMs): Promise<AvailableModel[]> {
    for (let attempt = 0; attempt < OPTIONAL_FLAGS.size + 1; attempt++) {
      const proc = this.start({ systemPrompt: '' });
      try {
        return await proc.listModels(timeoutMs);
      } catch (e) {
        const flag = e instanceof ClaudeError ? unknownOptionIn(e.details ?? '') : undefined;
        if (flag && OPTIONAL_FLAGS.has(flag) && !this.unsupported.has(flag)) {
          this.unsupported.add(flag);
          continue;
        }
        throw e;
      }
    }
    throw new ClaudeError('Claude CLI rejected its arguments.');
  }

  buildArgs(req: CliSpec, systemPromptFile: string): string[] {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      // Required by the CLI for stream-json output in print mode.
      '--verbose',
      // Text arrives as it is written, not only in the final result.
      '--include-partial-messages',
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

  private start(spec: CliSpec): CliProcess {
    return new CliProcess(this, spec, this.unsupported.size, this.opts.binary, (file) => this.buildArgs(spec, file));
  }

  /** The request's prepared process, if this CLI started it for the same spec with today's flags and nothing has used it. */
  private claim(req: ClaudeRequest): CliProcess | undefined {
    const w = req.warm;
    const fits =
      w instanceof CliProcess &&
      w.owner === this &&
      w.flagsVersion === this.unsupported.size &&
      w.spec.systemPrompt === req.systemPrompt &&
      w.spec.model === req.model &&
      w.spec.fallbackModel === req.fallbackModel &&
      w.spec.effort === req.effort;
    // A process that does not fit is left for its owner to dispose of.
    return fits && w.claim() ? w : undefined;
  }
}

interface StreamEvent {
  type?: string;
  /** For type "control_response". */
  response?: { subtype?: string; request_id?: string; error?: unknown; response?: { models?: unknown } };
  parent_tool_use_id?: string | null;
  event?: { type?: string; delta?: { type?: string; text?: unknown } };
}

/**
 * One CLI process. It is spawned at once and waits for a single prompt,
 * which `send` writes as a stream-json user message.
 */
class CliProcess implements WarmCli {
  /** A request has taken this process. */
  private claimed = false;
  /** The CLI sent its result, successful or not. */
  answered = false;
  private readonly dir: string;
  private readonly child: ChildProcess;
  private spawnError?: NodeJS.ErrnoException;
  private exited = false;
  private exitCode: number | null = null;
  private sent = false;
  private readonly stderr: Buffer[] = [];
  /** Recent stdout lines that were not JSON, for error details. */
  private readonly noise: string[] = [];
  private onEvent?: (ev: StreamEvent & ResultJson) => void;
  private onExit?: () => void;
  private readonly unusedTimer: NodeJS.Timeout;

  constructor(
    readonly owner: ClaudeCli,
    readonly spec: CliSpec,
    readonly flagsVersion: number,
    private readonly binary: string,
    buildArgs: (systemPromptFile: string) => string[],
  ) {
    this.dir = mkdtempSync(path.join(os.tmpdir(), 'claude-commit-'));
    const systemPromptFile = path.join(this.dir, 'system-prompt.txt');
    writeFileSync(systemPromptFile, spec.systemPrompt, { encoding: 'utf8', mode: 0o600 });
    const args = buildArgs(systemPromptFile);
    const isScript = /\.(cmd|bat)$/i.test(binary);
    this.child = spawn(isScript ? quoteForCmd(binary) : binary, isScript ? args.map(quoteForCmd) : args, {
      // A neutral directory, so no project CLAUDE.md or settings are picked up.
      cwd: os.tmpdir(),
      env: claudeEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: isScript,
      windowsHide: true,
    });
    const decoder = new StringDecoder('utf8');
    let buffered = '';
    this.child.stdout!.on('data', (d: Buffer) => {
      buffered += decoder.write(d);
      let nl: number;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        this.line(buffered.slice(0, nl));
        buffered = buffered.slice(nl + 1);
      }
    });
    this.child.stderr!.on('data', (d: Buffer) => this.stderr.push(d));
    this.child.stdin!.on('error', () => undefined); // The process may exit before reading everything.
    this.child.on('error', (e: NodeJS.ErrnoException) => {
      this.spawnError = e;
      this.ended();
    });
    this.unusedTimer = setTimeout(() => this.dispose(), UNUSED_LIMIT_MS);
    this.unusedTimer.unref();
    this.child.on('close', (code) => {
      const tail = buffered + decoder.end();
      if (tail.trim()) {
        this.line(tail);
      }
      this.exitCode = code;
      this.ended();
    });
  }

  /** Mark the process as taken by a request; false if something already took it. */
  claim(): boolean {
    if (this.claimed) {
      return false;
    }
    this.claimed = true;
    return true;
  }

  dispose(): void {
    if (!this.sent) {
      this.stop();
    }
  }

  send(req: ClaudeRequest, timeoutMs: number): Promise<ClaudeResponse> {
    this.claimed = true;
    this.sent = true;
    clearTimeout(this.unusedTimer);
    const started = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      let text = '';
      const settle = (fn: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        this.onEvent = undefined;
        this.onExit = undefined;
        fn();
      };
      // Stop the CLI and settle now, without waiting for 'close': a grandchild
      // process can keep the pipes open after the direct child is gone.
      const fail = (error: Error) => {
        this.stop();
        settle(() => reject(error));
      };
      const onAbort = () => fail(new CancelledError());
      const timer = setTimeout(
        () =>
          fail(
            new ClaudeError(
              `Claude CLI timed out after ${Math.round(timeoutMs / 1000)}s. ` +
                'Raise claudeGitCommitMessage.timeoutSeconds if large changesets need longer.',
              undefined,
              'timeout',
            ),
          ),
        timeoutMs,
      );
      req.signal?.addEventListener('abort', onAbort, { once: true });

      this.onEvent = (ev) => {
        if (ev.type === 'stream_event') {
          // Events from inside a tool call are not the reply.
          if (ev.parent_tool_use_id) {
            return;
          }
          const e = ev.event;
          if (e?.type === 'message_start') {
            text = ''; // A new reply, for example after switching to the fallback model.
          } else if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') {
            text += e.delta.text;
            try {
              req.onText?.(text);
            } catch {
              // A display problem must not fail the request.
            }
          }
          return;
        }
        if (ev.type !== 'result') {
          return;
        }
        this.answered = true;
        this.finishInput();
        if (!ev.is_error && typeof ev.result === 'string') {
          const reply = ev.result;
          settle(() => resolve({ text: reply, durationMs: Date.now() - started, ...usageOf(ev) }));
          return;
        }
        const errors = Array.isArray(ev.errors) ? ev.errors.filter((x): x is string => typeof x === 'string') : [];
        const detail = [ev.result, ...errors, this.stderrText()].filter(Boolean).join('\n') || 'no output';
        const failure = describeFailure(detail, null);
        settle(() => reject(new ClaudeError(failure.message, detail, failure.code)));
      };
      this.onExit = () => {
        const error = req.signal?.aborted && !this.spawnError ? new CancelledError() : this.exitError();
        settle(() => reject(error));
      };

      if (this.exited) {
        this.onExit();
        return;
      }
      const message = { type: 'user', message: { role: 'user', content: req.prompt } };
      this.child.stdin!.write(`${JSON.stringify(message)}\n`, 'utf8');
    });
  }

  /** Send an `initialize` control request and return the models in its reply, then stop the process. */
  listModels(timeoutMs: number): Promise<AvailableModel[]> {
    this.claimed = true;
    clearTimeout(this.unusedTimer);
    const requestId = `models-${Date.now()}`;
    return new Promise((resolve, reject) => {
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        this.onEvent = undefined;
        this.onExit = undefined;
        this.stop();
        fn();
      };
      const timer = setTimeout(
        () => finish(() => reject(new ClaudeError(`Claude CLI did not list its models within ${Math.round(timeoutMs / 1000)}s.`, undefined, 'timeout'))),
        timeoutMs,
      );
      this.onEvent = (ev) => {
        if (ev.type === 'result') {
          // Not expected without a prompt; an error result says why the CLI cannot answer.
          const detail = [ev.result, this.stderrText()].filter(Boolean).join('\n') || 'no output';
          const failure = describeFailure(detail, null);
          finish(() => reject(new ClaudeError(failure.message, detail, failure.code)));
          return;
        }
        if (ev.type !== 'control_response' || ev.response?.request_id !== requestId) {
          return;
        }
        const r = ev.response;
        if (r.subtype !== 'success') {
          const detail = typeof r.error === 'string' ? r.error : JSON.stringify(r.error ?? r);
          finish(() => reject(new ClaudeError(`Claude CLI could not list its models: ${firstLine(detail)}`, detail)));
          return;
        }
        const models = parseModelList(r.response?.models);
        finish(() =>
          models.length ? resolve(models) : reject(new ClaudeError('This Claude CLI does not list its models; update Claude Code to get the model list.')),
        );
      };
      this.onExit = () => {
        const error = this.exitError();
        finish(() => reject(error));
      };
      if (this.exited) {
        this.onExit();
        return;
      }
      const message = { type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } };
      this.child.stdin!.write(`${JSON.stringify(message)}\n`, 'utf8');
    });
  }

  /** Why the process ended before it answered. */
  private exitError(): ClaudeError {
    const e = this.spawnError;
    if (e) {
      return e.code === 'ENOENT'
        ? new ClaudeError(`Claude CLI not found at ${this.binary}.`, undefined, 'not-found')
        : new ClaudeError(`Could not start Claude CLI: ${e.message}`);
    }
    const detail = [this.stderrText(), ...this.noise].filter(Boolean).join('\n');
    const failure = describeFailure(detail, this.exitCode);
    return new ClaudeError(failure.message, detail, failure.code);
  }

  private line(raw: string): void {
    const line = raw.trim();
    if (!line) {
      return;
    }
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      ev = undefined;
    }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      this.noise.push(line.length > 1000 ? `${line.slice(0, 1000)}…` : line);
      if (this.noise.length > 20) {
        this.noise.shift();
      }
      return;
    }
    this.onEvent?.(ev as StreamEvent & ResultJson);
  }

  private ended(): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    clearTimeout(this.unusedTimer);
    void fs.rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
    this.onExit?.();
  }

  /** The reply is in: close stdin so the CLI exits, and stop it if it lingers. */
  private finishInput(): void {
    this.child.stdin?.end();
    setTimeout(() => {
      if (!this.exited) {
        this.stop();
      }
    }, EXIT_GRACE_MS).unref();
  }

  private stop(): void {
    this.child.stdin?.end();
    killTree(this.child);
    if (this.spawnError || this.child.pid === undefined) {
      this.ended();
    }
  }

  private stderrText(): string {
    return Buffer.concat(this.stderr).toString('utf8').trim();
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
  errors?: unknown[];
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
        'The request was too large for the model\'s context window. Lower claudeGitCommitMessage.contextWindow or claudeGitCommitMessage.singlePassMaxChars.',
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

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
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
    return isExecutable(p) ? { path: p, source: 'setting claudeGitCommitMessage.claudePath' } : undefined;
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
