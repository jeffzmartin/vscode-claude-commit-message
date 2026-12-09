import { collectChanges } from './changes';
import { ClaudeCli, ClaudeError, ClaudeErrorCode, ClaudeResponse, CliSpec, WarmCli } from './claude';
import { Git } from './git';
import { estimateTokens, formatTokens } from './models';
import {
  CHUNK_SYSTEM_PROMPT,
  MERGE_SYSTEM_PROMPT,
  RepoContext,
  chunkUserPrompt,
  cleanMessage,
  fileLine,
  finalSystemPrompt,
  finalUserPrompt,
  mergeUserPrompt,
  renderOverview,
} from './prompts';
import { CancelledError, Changeset, FileChange, Logger, Settings, throwIfAborted } from './types';

export interface GenerateOptions {
  git: Git;
  claude: ClaudeCli;
  settings: Settings;
  userNotes?: string;
  signal?: AbortSignal;
  log?: Logger;
  progress?: (message: string) => void;
  /** Called with the commit message written so far while the final request streams it in. */
  onMessageText?: (textSoFar: string) => void;
  /** Waits between retries; must reject when `signal` aborts. Tests replace it to avoid real waits. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface GenerateResult {
  message: string;
  changeset: Changeset;
  strategy: 'single' | 'chunked';
  requests: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** Model that wrote the final message, as reported by the CLI (else the configured model). */
  finalModel: string;
  /** Context window the CLI reported for that model, if it did. */
  reportedContextWindow?: number;
}

export class NoChangesError extends Error {
  constructor() {
    super('There are no changes to describe.');
    this.name = 'NoChangesError';
  }
}

/** Overview text larger than this is cut before going into chunk prompts. */
const CHUNK_OVERVIEW_LIMIT = 8000;
/** Merge rounds allowed when chunk summaries are themselves too large. */
const MAX_MERGE_ROUNDS = 3;
/** Retries for the request that writes the message: losing it wastes every summary already paid for. */
const FINAL_RETRIES = 2;
/** Retries for each chunk-summary and merge request. */
const BATCH_RETRIES = 1;

/** First retry waits for general failures and for rate limits; doubled per attempt up to the cap. */
export const RETRY_BASE_MS = 2000;
export const RATE_LIMIT_BASE_MS = 5000;
export const RETRY_MAX_MS = 30000;

/**
 * Milliseconds to wait before retry number `attempt` (0 for the first retry):
 * the base doubled per attempt and capped at RETRY_MAX_MS, then shortened by
 * up to 25% at random so parallel requests do not retry in lockstep. The
 * result is never above the cap.
 */
export function retryDelayMs(attempt: number, rateLimited: boolean, random: () => number = Math.random): number {
  const base = rateLimited ? RATE_LIMIT_BASE_MS : RETRY_BASE_MS;
  const capped = Math.min(RETRY_MAX_MS, base * 2 ** Math.max(0, attempt));
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(capped * (0.75 + 0.25 * r));
}

/**
 * Failures that a retry will not fix: sign-in, an overlong prompt, a missing
 * CLI, and a timeout (which already waited the full timeout). Cancellation
 * and errors that are not from the CLI are never retried either.
 */
const NOT_RETRYABLE: ReadonlySet<ClaudeErrorCode> = new Set<ClaudeErrorCode>(['not-signed-in', 'context-too-long', 'not-found', 'timeout']);

export function isRetryable(e: unknown): boolean {
  return e instanceof ClaudeError && !(e.code !== undefined && NOT_RETRYABLE.has(e.code));
}

/** The process that writes the final message: known from the settings alone, before any change is read. */
function finalSpec(settings: Settings): CliSpec {
  return {
    systemPrompt: finalSystemPrompt(settings),
    model: settings.model,
    effort: settings.effort || undefined,
    fallbackModel: settings.fallbackModel || undefined,
  };
}

export async function generateCommitMessage(opts: GenerateOptions): Promise<GenerateResult> {
  // An inner signal lets one failed request stop its siblings without
  // treating the failure as a user cancellation.
  const inner = new AbortController();
  const onOuterAbort = () => inner.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  if (opts.signal?.aborted) {
    inner.abort();
  }
  // Start the CLI for the final message now, so its startup overlaps with
  // reading the changes (and, for large changesets, with the summaries).
  let warm: WarmCli | undefined;
  if (!inner.signal.aborted) {
    try {
      warm = opts.claude.prepare(finalSpec(opts.settings));
    } catch (e) {
      opts.log?.warn(`Could not start the Claude CLI ahead of time: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    return await generate(opts, inner, warm);
  } finally {
    opts.signal?.removeEventListener('abort', onOuterAbort);
    inner.abort();
    warm?.dispose();
  }
}

async function generate(opts: GenerateOptions, inner: AbortController, warm: WarmCli | undefined): Promise<GenerateResult> {
  const { git, claude, settings, log } = opts;
  const signal = inner.signal;
  const progress = opts.progress ?? (() => undefined);
  const sleep = opts.sleep ?? delay;
  let requests = 0;
  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  interface AskOptions {
    effort?: string;
    fallbackModel?: string;
    retries?: number;
    warm?: WarmCli;
    onText?: (textSoFar: string) => void;
  }
  const ask = async (systemPrompt: string, prompt: string, model: string, o: AskOptions = {}) => {
    for (let attempt = 0; ; attempt++) {
      const id = ++requests;
      try {
        const r = await claude.run({
          systemPrompt,
          prompt,
          model,
          effort: o.effort,
          fallbackModel: o.fallbackModel,
          signal,
          warm: o.warm,
          onText: o.onText,
        });
        costUsd += r.costUsd ?? 0;
        inputTokens += r.inputTokens ?? 0;
        outputTokens += r.outputTokens ?? 0;
        const answered = r.model && r.model !== model ? ` (${r.model})` : '';
        const tokens = r.inputTokens ? `${formatTokens(r.inputTokens)} tokens` : `~${formatTokens(estimateTokens(systemPrompt.length + prompt.length))} tokens est.`;
        log?.info(
          `  request ${id}: ${model}${answered}, ${prompt.length} chars in (${tokens}), ` +
            `${r.text.length} chars out${r.outputTokens ? ` (${formatTokens(r.outputTokens)} tokens)` : ''}, ${r.durationMs}ms`,
        );
        return r;
      } catch (e) {
        const retries = o.retries ?? 0;
        if (!isRetryable(e) || attempt >= retries || signal.aborted) {
          throw e;
        }
        const err = e as ClaudeError;
        const wait = retryDelayMs(attempt, err.code === 'rate-limited');
        log?.warn(`  request ${id} failed (${err.message}); retry ${attempt + 1}/${retries} in ${(wait / 1000).toFixed(1)}s`);
        await sleep(wait, signal);
      }
    }
  };
  const spec = finalSpec(settings);
  const onMessageText = opts.onMessageText;
  const finalOptions: AskOptions = {
    effort: spec.effort,
    fallbackModel: spec.fallbackModel,
    retries: FINAL_RETRIES,
    // Used by the first attempt only; a retry or a mismatch starts a new process.
    warm,
    onText: onMessageText ? (text) => onMessageText(cleanMessage(text)) : undefined,
  };
  const finish = (raw: ClaudeResponse, strategy: GenerateResult['strategy']): GenerateResult => ({
    message: cleanMessage(raw.text),
    changeset,
    strategy,
    requests,
    costUsd,
    inputTokens,
    outputTokens,
    finalModel: raw.model || settings.model,
    reportedContextWindow: raw.contextWindow,
  });
  const failFast = () => inner.abort();

  progress('Reading changes…');
  const started = Date.now();
  const [changeset, context] = await Promise.all([
    collectChanges(git, { settings, signal, log }),
    repoContext(git, settings, signal),
  ]);
  context.userNotes = opts.userNotes;
  context.initialCommit = changeset.initial;
  throwIfAborted(signal);
  if (changeset.files.length === 0) {
    throw new NoChangesError();
  }

  const withContent = changeset.files.filter((f) => f.patch.length > 0);
  const diffChars = withContent.reduce((s, f) => s + f.patch.length, 0);
  const overview = renderOverview(changeset);
  log?.info(
    `Mode: ${changeset.mode}; ${changeset.files.length} file(s) (${changeset.untrackedCount} untracked), ` +
      `${withContent.length} with diff content, ${diffChars} diff chars; collected in ${Date.now() - started}ms`,
  );

  const system = spec.systemPrompt;
  const singlePrompt = finalUserPrompt({ context, overview, diffs: joinDiffs(withContent) });
  const singleChars = singlePrompt.length + system.length;
  log?.info(
    `Context window ${formatTokens(settings.contextWindowTokens)} tokens; single-request budget ` +
      `${settings.singlePassMaxChars} chars; this changeset needs ${singleChars} chars (~${formatTokens(estimateTokens(singleChars))} tokens)`,
  );

  // Lowered for the rest of the run if the model turns out to have a smaller window.
  let budget = settings.singlePassMaxChars;
  if (singleChars <= budget) {
    log?.info('Strategy: single request');
    progress(`Writing message for ${changeset.files.length} file(s)…`);
    try {
      return finish(await ask(system, singlePrompt, settings.model, finalOptions), 'single');
    } catch (e) {
      // The budget is an estimate; if the model's window is smaller than
      // planned for, summarize in groups instead of failing.
      if (!(e instanceof ClaudeError && e.code === 'context-too-long') || withContent.length === 0) {
        throw e;
      }
      budget = Math.floor(budget / 2);
      log?.warn(`Single request was too large for the context window; switching to group summaries with a ${budget}-char budget.`);
    }
  }

  // Large changeset: summarize groups of files, then write the message from the summaries.
  // A group is never larger than the single-request budget.
  const chunks = makeChunks(withContent, Math.min(settings.chunkMaxChars, budget));
  log?.info(`Strategy: chunked; ${chunks.length} group(s) summarized with ${settings.batchModel}`);
  const chunkOverview =
    overview.length > CHUNK_OVERVIEW_LIMIT
      ? `${overview.slice(0, CHUNK_OVERVIEW_LIMIT)}\n... [overview cut]`
      : overview;

  let done = 0;
  progress(`Summarizing ${chunks.length} group(s) of files (0/${chunks.length})…`);
  let summaries = await mapLimit(chunks, settings.concurrency, async (chunk, i) => {
    const prompt = chunkUserPrompt({
      overview: chunkOverview,
      fileList: chunk.map((f) => `- ${fileLine(f)}`).join('\n'),
      diffs: joinDiffs(chunk),
      index: i + 1,
      total: chunks.length,
      userNotes: opts.userNotes,
    });
    const summary = await ask(CHUNK_SYSTEM_PROMPT, prompt, settings.batchModel, { retries: BATCH_RETRIES });
    done++;
    progress(`Summarizing ${chunks.length} group(s) of files (${done}/${chunks.length})…`);
    return summary.text.trim();
  }, failFast);

  // If the summaries are still too large for the final request, merge them in rounds.
  const finalBase = finalUserPrompt({ context, overview, summaries: [] }).length + system.length;
  for (let round = 1; round <= MAX_MERGE_ROUNDS; round++) {
    const total = summaries.reduce((s, x) => s + x.length + 20, 0);
    if (finalBase + total <= budget || summaries.length <= 1) {
      break;
    }
    const groups = groupBySize(summaries, settings.chunkMaxChars);
    if (groups.length >= summaries.length) {
      break; // Cannot shrink further by grouping.
    }
    log?.info(`Merge round ${round}: ${summaries.length} summaries -> ${groups.length}`);
    progress(`Combining summaries (round ${round})…`);
    summaries = await mapLimit(
      groups,
      settings.concurrency,
      (g) => ask(MERGE_SYSTEM_PROMPT, mergeUserPrompt(g), settings.batchModel, { retries: BATCH_RETRIES }).then((r) => r.text.trim()),
      failFast,
    );
  }

  progress('Writing commit message…');
  const finalOverview =
    finalBase + summaries.reduce((s, x) => s + x.length, 0) > budget
      ? overview.slice(0, Math.max(4000, budget / 4)) + '\n... [overview cut]'
      : overview;
  const raw = await ask(system, finalUserPrompt({ context, overview: finalOverview, summaries }), settings.model, finalOptions);
  return finish(raw, 'chunked');
}

async function repoContext(git: Git, settings: Settings, signal?: AbortSignal): Promise<RepoContext> {
  const [branch, log] = await Promise.all([
    // symbolic-ref also works before the initial commit; it fails on a detached HEAD.
    git
      .run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { okCodes: [0, 1, 128], signal })
      .then((r) => (r.code === 0 ? r.stdout.trim() : undefined)),
    settings.recentCommitCount > 0
      ? git
          .run(['log', `-n${settings.recentCommitCount}`, '--no-merges', '--no-show-signature', '--format=%s'], { okCodes: [0, 128], signal })
          .then((r) => (r.code === 0 ? r.stdout.split('\n').filter(Boolean) : []))
      : Promise.resolve([]),
  ]);
  return { branch: branch || undefined, recentSubjects: log };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new CancelledError());
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function joinDiffs(files: FileChange[]): string {
  return files.map((f) => f.patch.trimEnd()).join('\n\n');
}

/**
 * Pack files into as few groups as `maxChars` diff characters each allows,
 * evenly sized. A summary takes about as long to write whatever its group's
 * size, and the groups run in parallel, so few groups of equal size finish
 * soonest. Files arrive sorted by path, so related files stay together; a
 * group also ends at a directory boundary once it is nearly at its share.
 */
export function makeChunks(files: FileChange[], maxChars: number): FileChange[][] {
  let remaining = files.reduce((s, f) => s + f.patch.length, 0);
  let groupsLeft = Math.max(1, Math.ceil(remaining / maxChars));
  // Recomputed after each group, so one that ends early gives its share to the rest.
  let target = remaining / groupsLeft;
  const chunks: FileChange[][] = [];
  let current: FileChange[] = [];
  let size = 0;
  let currentDir = '';
  for (const f of files) {
    const len = f.patch.length;
    const dir = topDirs(f.path);
    const full = size + len > maxChars;
    // Stop here if the group is nearer its share without this file than with it.
    // The last planned group takes everything that fits, so no small group trails it.
    const atShare = groupsLeft > 1 && size + len / 2 > target;
    const niceBreak = groupsLeft > 1 && size > target * 0.9 && dir !== currentDir;
    if (current.length > 0 && (full || atShare || niceBreak)) {
      chunks.push(current);
      remaining -= size;
      groupsLeft = Math.max(1, groupsLeft - 1);
      target = remaining / groupsLeft;
      current = [];
      size = 0;
    }
    current.push(f);
    size += len;
    currentDir = dir;
  }
  if (current.length) {
    chunks.push(current);
  }
  return chunks;
}

function topDirs(p: string): string {
  return p.split('/').slice(0, 2).join('/');
}

function groupBySize(items: string[], maxChars: number): string[][] {
  const groups: string[][] = [];
  let cur: string[] = [];
  let size = 0;
  for (const s of items) {
    if (cur.length && size + s.length > maxChars) {
      groups.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(s);
    size += s.length;
  }
  if (cur.length) {
    groups.push(cur);
  }
  return groups;
}

/**
 * Map with a concurrency limit. The first failure stops scheduling new work,
 * calls `onFail` (to cancel work already running) and is the error thrown.
 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  onFail?: () => void,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown = null;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        // Keep the real cause, not the cancellations it triggers in siblings.
        if (!failed || (firstError instanceof CancelledError && !(e instanceof CancelledError))) {
          firstError = e;
        }
        failed = true;
        onFail?.();
      }
    }
  });
  await Promise.all(workers);
  if (failed) {
    throw firstError;
  }
  return results;
}
