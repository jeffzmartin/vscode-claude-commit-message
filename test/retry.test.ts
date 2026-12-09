import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ClaudeCli, ClaudeError, ClaudeErrorCode, ClaudeRequest, ClaudeResponse } from '../src/core/claude';
import { Git } from '../src/core/git';
import {
  GenerateOptions,
  RATE_LIMIT_BASE_MS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  generateCommitMessage,
  isRetryable,
  retryDelayMs,
} from '../src/core/pipeline';
import { CHUNK_SYSTEM_PROMPT } from '../src/core/prompts';
import { CancelledError, Settings } from '../src/core/types';
import { baseSettings } from './helpers';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A repo with one staged file, enough for generateCommitMessage to have something to describe. */
function stagedRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-retry-'));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  writeFileSync(join(dir, 'a.txt'), 'one changed\n');
  git('add', 'a.txt');
  return dir;
}

const err = (code: ClaudeErrorCode | undefined, message = `failure ${code ?? 'generic'}`) =>
  new ClaudeError(message, undefined, code);

/** A ClaudeCli stand-in that answers each call from `reply` and records every request. */
function fakeClaude(reply: (req: ClaudeRequest, n: number) => ClaudeResponse) {
  const calls: ClaudeRequest[] = [];
  const cli = {
    run: async (req: ClaudeRequest) => {
      calls.push(req);
      return reply(req, calls.length);
    },
    prepare: () => ({ dispose() {} }),
  } as unknown as ClaudeCli;
  return { cli, calls };
}

/** Records requested waits instead of sleeping. */
function fakeSleep() {
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  return { sleep, waits };
}

function options(cli: ClaudeCli, sleep: GenerateOptions['sleep'], settings: Partial<Settings> = {}): GenerateOptions {
  return {
    git: new Git('git', stagedRepo()),
    claude: cli,
    settings: { ...baseSettings, recentCommitCount: 0, ...settings },
    sleep,
  };
}

/** Small enough that the single request is skipped and the changeset is summarized in groups. */
const chunked: Partial<Settings> = { singlePassMaxChars: 100 };

test('retryDelayMs doubles per attempt from the right base', () => {
  const top = () => 1; // no jitter reduction
  assert.equal(retryDelayMs(0, false, top), RETRY_BASE_MS);
  assert.equal(retryDelayMs(1, false, top), RETRY_BASE_MS * 2);
  assert.equal(retryDelayMs(2, false, top), RETRY_BASE_MS * 4);
  assert.equal(retryDelayMs(0, true, top), RATE_LIMIT_BASE_MS);
  assert.equal(retryDelayMs(1, true, top), RATE_LIMIT_BASE_MS * 2);
  assert.ok(RATE_LIMIT_BASE_MS > RETRY_BASE_MS);
});

test('retryDelayMs is capped', () => {
  for (const rateLimited of [false, true]) {
    assert.equal(retryDelayMs(10, rateLimited, () => 1), RETRY_MAX_MS);
    assert.equal(retryDelayMs(50, rateLimited, () => 1), RETRY_MAX_MS);
    assert.ok(retryDelayMs(50, rateLimited, () => 0) >= RETRY_MAX_MS * 0.75);
  }
});

test('retryDelayMs jitter stays between 75% and 100% of the backoff', () => {
  for (const [attempt, rateLimited] of [[0, false], [1, false], [0, true], [2, true], [9, true]] as const) {
    const full = Math.min(RETRY_MAX_MS, (rateLimited ? RATE_LIMIT_BASE_MS : RETRY_BASE_MS) * 2 ** attempt);
    assert.equal(retryDelayMs(attempt, rateLimited, () => 0), full * 0.75);
    assert.equal(retryDelayMs(attempt, rateLimited, () => 1), full);
    for (let i = 0; i < 200; i++) {
      const ms = retryDelayMs(attempt, rateLimited);
      assert.ok(ms >= full * 0.75 && ms <= full, `${ms} outside [${full * 0.75}, ${full}]`);
    }
  }
  // Real randomness actually varies the wait.
  const samples = new Set(Array.from({ length: 50 }, () => retryDelayMs(1, true)));
  assert.ok(samples.size > 1);
});

test('isRetryable allows transient CLI failures only', () => {
  assert.ok(isRetryable(err('rate-limited')));
  assert.ok(isRetryable(err(undefined)));
  for (const code of ['not-signed-in', 'context-too-long', 'not-found', 'timeout'] as const) {
    assert.ok(!isRetryable(err(code)), code);
  }
  assert.ok(!isRetryable(new CancelledError()));
  assert.ok(!isRetryable(new Error('boom')));
  assert.ok(!isRetryable('boom'));
});

test('the single final request retries after a rate limit', async () => {
  const { cli, calls } = fakeClaude((_req, n) => {
    if (n === 1) {
      throw err('rate-limited', 'Claude is rate limited or overloaded: 529');
    }
    return { text: 'Change a.txt' };
  });
  const { sleep, waits } = fakeSleep();
  const r = await generateCommitMessage(options(cli, sleep));
  assert.equal(r.strategy, 'single');
  assert.equal(r.message, 'Change a.txt');
  assert.equal(calls.length, 2);
  assert.equal(r.requests, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= RATE_LIMIT_BASE_MS * 0.75 && waits[0] <= RATE_LIMIT_BASE_MS, String(waits[0]));
});

test('the final request gives up after two retries with growing waits', async () => {
  const { cli, calls } = fakeClaude(() => {
    throw err(undefined, 'Claude CLI failed (exit 1): boom');
  });
  const { sleep, waits } = fakeSleep();
  await assert.rejects(generateCommitMessage(options(cli, sleep)), /boom/);
  assert.equal(calls.length, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= RETRY_BASE_MS * 0.75 && waits[0] <= RETRY_BASE_MS);
  assert.ok(waits[1] >= RETRY_BASE_MS * 2 * 0.75 && waits[1] <= RETRY_BASE_MS * 2);
});

for (const code of ['not-signed-in', 'timeout', 'not-found'] as const) {
  test(`the final request is not retried after ${code}`, async () => {
    const failure = err(code);
    const { cli, calls } = fakeClaude(() => {
      throw failure;
    });
    const { sleep, waits } = fakeSleep();
    await assert.rejects(generateCommitMessage(options(cli, sleep)), (e) => e === failure);
    assert.equal(calls.length, 1);
    assert.equal(waits.length, 0);
  });
}

test('the chunked final request retries after a rate limit without redoing summaries', async () => {
  let finalCalls = 0;
  const { cli, calls } = fakeClaude((req) => {
    if (req.systemPrompt === CHUNK_SYSTEM_PROMPT) {
      return { text: 'Summary of a.txt' };
    }
    finalCalls++;
    if (finalCalls === 1) {
      throw err('rate-limited');
    }
    return { text: 'Change a.txt from summaries' };
  });
  const { sleep, waits } = fakeSleep();
  const r = await generateCommitMessage(options(cli, sleep, chunked));
  assert.equal(r.strategy, 'chunked');
  assert.equal(r.message, 'Change a.txt from summaries');
  assert.equal(calls.filter((c) => c.systemPrompt === CHUNK_SYSTEM_PROMPT).length, 1);
  assert.equal(finalCalls, 2);
  assert.equal(waits.length, 1);
});

test('a chunk summary is retried once, then the run fails', async () => {
  const { cli, calls } = fakeClaude((req) => {
    if (req.systemPrompt === CHUNK_SYSTEM_PROMPT) {
      throw err('rate-limited');
    }
    return { text: 'unreachable' };
  });
  const { sleep, waits } = fakeSleep();
  await assert.rejects(generateCommitMessage(options(cli, sleep, chunked)), /rate-limited/);
  assert.equal(calls.length, 2);
  assert.equal(waits.length, 1);
});

test('context-too-long on the single request falls back to chunked mode without a retry', async () => {
  const { cli, calls } = fakeClaude((req, n) => {
    if (n === 1) {
      throw err('context-too-long');
    }
    return { text: req.systemPrompt === CHUNK_SYSTEM_PROMPT ? 'Summary' : 'Change a.txt' };
  });
  const { sleep, waits } = fakeSleep();
  const r = await generateCommitMessage(options(cli, sleep));
  assert.equal(r.strategy, 'chunked');
  assert.equal(r.message, 'Change a.txt');
  assert.equal(calls.length, 3); // too long, one summary, final
  assert.equal(waits.length, 0);
});

test('cancelling during a retry wait stops the run promptly', async () => {
  const controller = new AbortController();
  const { cli, calls } = fakeClaude(() => {
    setTimeout(() => controller.abort(), 20);
    throw err('rate-limited');
  });
  // Uses the real, abort-aware wait (several seconds) and cancels it early.
  const opts: GenerateOptions = { ...options(cli, undefined), signal: controller.signal };
  const started = Date.now();
  await assert.rejects(generateCommitMessage(opts), CancelledError);
  assert.ok(Date.now() - started < 2000, 'should not wait out the backoff');
  assert.equal(calls.length, 1);
});
