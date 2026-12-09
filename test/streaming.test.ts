import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ClaudeCli, ClaudeError, ClaudeRequest, CliSpec } from '../src/core/claude';
import { Git } from '../src/core/git';
import { generateCommitMessage } from '../src/core/pipeline';
import { CancelledError } from '../src/core/types';
import { baseSettings } from './helpers';

const posixOnly = { skip: process.platform === 'win32' ? 'uses a shebang script as the fake CLI' : false };
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-stream-'));
  dirs.push(dir);
  return dir;
}

/**
 * A stand-in for the Claude CLI that speaks stream-json. Behaviour is chosen
 * with extra arguments: --fake-log <file> records each start's arguments,
 * --fake-reject <name> fails as an unknown option when --<name> is passed,
 * --fake-mode ok | not-signed-in | crash | hang | exit-early-once.
 */
const FAKE_CLI = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const log = opt('--fake-log');
if (log) fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const rejected = opt('--fake-reject');
if (rejected && args.includes('--' + rejected)) {
  process.stderr.write("error: unknown option '--" + rejected + "'\\n");
  process.exit(1);
}
const mode = opt('--fake-mode') || 'ok';
if (mode === 'exit-early-once') {
  const marker = path.join(path.dirname(log), 'exited-once');
  if (!fs.existsSync(marker)) { fs.writeFileSync(marker, ''); process.exit(0); }
}
if (mode === 'crash-at-start') { process.stderr.write('boom\\n'); process.exit(3); }
const system = fs.readFileSync(opt('--system-prompt-file'), 'utf8');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init' });
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (msg.type === 'control_request') control(msg);
    else handle(msg.message.content);
  }
});
function control(msg) {
  if (mode === 'no-models') {
    out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'Unknown request' } });
    return;
  }
  const models = [
    { value: 'default', resolvedModel: 'claude-sonnet-5-5', displayName: 'Default (recommended)' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
    { value: 'claude-opus-5', displayName: 'Opus 5' },
    { value: 'haiku', resolvedModel: 'claude-haiku-5-5' },
  ];
  out({ type: 'control_response', response: { subtype: 'success', request_id: 'other', response: { models: [] } } });
  out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models } } });
}
process.stdin.on('end', () => process.exit(0));
function handle(prompt) {
  if (mode === 'hang') return;
  if (mode === 'not-signed-in') { out({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }); return; }
  if (mode === 'crash') { process.stderr.write('boom\\n'); process.exit(3); }
  const reply = 'echo: ' + prompt + ' [' + system + ']';
  out({ type: 'stream_event', event: { type: 'message_start' } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply.slice(0, 5) } } });
  out({ type: 'stream_event', parent_tool_use_id: 'tool', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'IGNORED' } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply.slice(5) } } });
  out({ type: 'result', is_error: false, result: reply, total_cost_usd: 0.002, usage: { input_tokens: 10, output_tokens: 5 } });
}
`;

function fakeCli(extraArgs: string[] = [], timeoutMs = 10000) {
  const dir = tempDir();
  const binary = join(dir, 'claude');
  writeFileSync(binary, FAKE_CLI);
  chmodSync(binary, 0o755);
  const logFile = join(dir, 'starts.log');
  const cli = new ClaudeCli({ binary, safeMode: true, extraArgs: ['--fake-log', logFile, ...extraArgs], timeoutMs });
  const starts = (): string[][] =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  return { cli, starts };
}

const spec: CliSpec = { systemPrompt: 'SYS', model: 'haiku' };
const request = (over: Partial<ClaudeRequest> = {}): ClaudeRequest => ({ ...spec, prompt: 'hello', ...over });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `check` passes; fixed sleeps are flaky when the whole suite runs in parallel. */
async function until(check: () => boolean, what: string, limitMs = 10000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await wait(20);
  }
}

test('streams the reply as it is written and returns the result', posixOnly, async () => {
  const { cli, starts } = fakeCli();
  const seen: string[] = [];
  const r = await cli.run(request({ onText: (t) => seen.push(t) }));
  assert.equal(r.text, 'echo: hello [SYS]');
  assert.deepEqual(seen, ['echo:', 'echo: hello [SYS]']);
  assert.equal(r.costUsd, 0.002);
  assert.equal(r.inputTokens, 10);
  const args = starts()[0];
  for (const flag of ['--input-format', '--output-format', '--include-partial-messages', '--verbose']) {
    assert.ok(args.includes(flag), flag);
  }
});

test('a prepared process is used by the matching request', posixOnly, async () => {
  const { cli, starts } = fakeCli();
  const warm = cli.prepare(spec);
  try {
    await until(() => starts().length === 1, 'the prepared process to start');
    const r = await cli.run(request({ warm }));
    assert.equal(r.text, 'echo: hello [SYS]');
    assert.equal(starts().length, 1, 'no second process');
    // Used once only: a second request starts its own process.
    await cli.run(request({ warm }));
    assert.equal(starts().length, 2);
  } finally {
    warm.dispose();
  }
});

test('a prepared process for other options is not used', posixOnly, async () => {
  const { cli, starts } = fakeCli();
  const warm = cli.prepare({ ...spec, model: 'opus' });
  try {
    const r = await cli.run(request({ warm }));
    assert.equal(r.text, 'echo: hello [SYS]');
    assert.equal(starts().length, 2);
  } finally {
    warm.dispose();
  }
});

test('an unsupported optional flag is dropped, also when the prepared process rejected it', posixOnly, async () => {
  const { cli, starts } = fakeCli(['--fake-reject', 'include-partial-messages']);
  const warm = cli.prepare(spec);
  try {
    await until(() => starts().length === 1, 'the prepared process to start');
    const r = await cli.run(request({ warm }));
    assert.equal(r.text, 'echo: hello [SYS]');
    const all = starts();
    assert.equal(all.length, 2);
    assert.ok(all[0].includes('--include-partial-messages'));
    assert.ok(!all[1].includes('--include-partial-messages'));
  } finally {
    warm.dispose();
  }
});

test('a prepared process that ends without answering is replaced by a new one', posixOnly, async () => {
  // However the timing falls, before or after the prompt is sent.
  for (const pause of [0, 300]) {
    const { cli, starts } = fakeCli(['--fake-mode', 'exit-early-once']);
    const warm = cli.prepare(spec);
    try {
      await wait(pause);
      const r = await cli.run(request({ warm }));
      assert.equal(r.text, 'echo: hello [SYS]');
      assert.equal(starts().length, 2);
    } finally {
      warm.dispose();
    }
  }
});

test('a request that fails after answering is not retried with a new process', posixOnly, async () => {
  const { cli, starts } = fakeCli(['--fake-mode', 'not-signed-in']);
  const warm = cli.prepare(spec);
  try {
    await assert.rejects(cli.run(request({ warm })), (e: unknown) => e instanceof ClaudeError && e.code === 'not-signed-in');
    assert.equal(starts().length, 1);
  } finally {
    warm.dispose();
  }
});

test('listModels asks the CLI with an initialize request and stops it', posixOnly, async () => {
  const { cli, starts } = fakeCli();
  const models = await cli.listModels();
  assert.deepEqual(
    models.map((m) => m.id),
    ['default', 'opus', 'claude-opus-5', 'haiku'],
  );
  assert.equal(models[1].resolvedModel, 'claude-opus-5-5');
  assert.equal(starts().length, 1);
});

test('listModels reports a CLI that cannot list its models', posixOnly, async () => {
  const { cli } = fakeCli(['--fake-mode', 'no-models']);
  await assert.rejects(cli.listModels(), (e: unknown) => e instanceof ClaudeError && /could not list its models/.test(e.message));
});

test('listModels reports a CLI that exits first', posixOnly, async () => {
  const { cli } = fakeCli(['--fake-mode', 'crash-at-start']);
  await assert.rejects(cli.listModels(), (e: unknown) => e instanceof ClaudeError && /boom/.test(e.details ?? ''));
});

test('an error result is classified', posixOnly, async () => {
  const { cli } = fakeCli(['--fake-mode', 'not-signed-in']);
  await assert.rejects(cli.run(request()), (e: unknown) => e instanceof ClaudeError && e.code === 'not-signed-in');
});

test('a process that exits without a result reports its stderr', posixOnly, async () => {
  const { cli } = fakeCli(['--fake-mode', 'crash']);
  await assert.rejects(cli.run(request()), (e: unknown) => e instanceof ClaudeError && /exit 3/.test(e.message) && /boom/.test(e.message));
});

test('cancelling and timing out stop a request that never answers', posixOnly, async () => {
  const { cli } = fakeCli(['--fake-mode', 'hang']);
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 200);
  await assert.rejects(cli.run(request({ signal: abort.signal })), (e: unknown) => e instanceof CancelledError);
  const slow = fakeCli(['--fake-mode', 'hang'], 300).cli;
  await assert.rejects(slow.run(request()), (e: unknown) => e instanceof ClaudeError && e.code === 'timeout');
});

test('the pipeline prepares the final request before reading changes, uses it, and streams the message', async () => {
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');

  const prepared: CliSpec[] = [];
  let disposed = 0;
  const handle = { dispose: () => disposed++ };
  const requests: ClaudeRequest[] = [];
  const cli = {
    prepare: (s: CliSpec) => {
      prepared.push(s);
      return handle;
    },
    run: async (req: ClaudeRequest) => {
      requests.push(req);
      req.onText?.('"Add a');
      req.onText?.('"Add a second line"');
      return { text: '"Add a second line"' };
    },
  } as unknown as ClaudeCli;
  const streamed: string[] = [];
  const r = await generateCommitMessage({
    git: new Git('git', dir),
    claude: cli,
    settings: { ...baseSettings, effort: 'low' },
    onMessageText: (t) => streamed.push(t),
  });
  assert.equal(r.message, 'Add a second line');
  assert.equal(prepared.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].warm, handle);
  assert.equal(requests[0].systemPrompt, prepared[0].systemPrompt);
  assert.equal(requests[0].model, prepared[0].model);
  assert.equal(requests[0].effort, prepared[0].effort);
  assert.deepEqual(streamed, ['"Add a', 'Add a second line']);
  assert.equal(disposed, 1);
});
