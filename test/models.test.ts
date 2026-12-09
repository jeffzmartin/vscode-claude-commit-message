import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ClaudeCli, ClaudeError, ClaudeRequest, ClaudeResponse, describeFailure, usageOf } from '../src/core/claude';
import { Git } from '../src/core/git';
import { AvailableModel, closestModel, contextWindowTokens, formatTokens, isAlias, namesModel, parseModelList, singlePassBudget } from '../src/core/models';
import { generateCommitMessage } from '../src/core/pipeline';
import { baseSettings } from './helpers';

test('contextWindowTokens follows the setting, or the [1m] suffix on auto', () => {
  assert.equal(contextWindowTokens('auto', 'sonnet'), 200_000);
  assert.equal(contextWindowTokens('auto', 'sonnet[1m]'), 1_000_000);
  assert.equal(contextWindowTokens('auto', 'claude-opus-5-5[1M]'), 1_000_000);
  assert.equal(contextWindowTokens('200k', 'sonnet[1m]'), 200_000);
  assert.equal(contextWindowTokens('1m', 'haiku'), 1_000_000);
  // auto uses what the CLI reported for the model, once known.
  assert.equal(contextWindowTokens('auto', 'sonnet', 1_000_000), 1_000_000);
  assert.equal(contextWindowTokens('200k', 'sonnet', 1_000_000), 200_000);
});

test('singlePassBudget keeps the old default for 200K and scales with the window', () => {
  assert.equal(singlePassBudget(0, 200_000), 150_000);
  // Capped so a request stays under 200K tokens.
  assert.equal(singlePassBudget(0, 1_000_000), 600_000);
  assert.equal(singlePassBudget(42_000, 1_000_000), 42_000);
});

test('formatTokens is compact', () => {
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(12_345), '12.3K');
  assert.equal(formatTokens(200_000), '200K');
  assert.equal(formatTokens(1_000_000), '1M');
  assert.equal(formatTokens(1_500_000), '1.5M');
});

test('usageOf reads tokens, models and cost, and tolerates missing fields', () => {
  const u = usageOf({
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 },
    modelUsage: {
      // A side call can write more output than a one-word reply; input size decides.
      'claude-haiku-5-5': { inputTokens: 300, outputTokens: 40, contextWindow: 1_000_000 },
      'claude-sonnet-5-5': { inputTokens: 2, cacheReadInputTokens: 5000, outputTokens: 2, contextWindow: 200_000 },
    },
  });
  assert.deepEqual(u, { costUsd: 0.01, inputTokens: 1110, outputTokens: 50, model: 'claude-sonnet-5-5', contextWindow: 200_000 });
  assert.deepEqual(usageOf({}), {
    costUsd: undefined,
    inputTokens: undefined,
    outputTokens: undefined,
    model: undefined,
    contextWindow: undefined,
  });
});

test('namesModel matches ids to aliases and full names', () => {
  assert.ok(namesModel('claude-sonnet-5-5', 'sonnet'));
  assert.ok(namesModel('claude-sonnet-5-5', 'sonnet[1m]'));
  assert.ok(namesModel('claude-opus-5-5', 'claude-opus-5-5'));
  assert.ok(!namesModel('claude-haiku-5-5', 'sonnet'));
  assert.ok(!namesModel('claude-haiku-5-5', ''));
});

// As the CLI lists them (Claude Code 2.1.339).
const OFFERED: AvailableModel[] = parseModelList([
  { value: 'default', resolvedModel: 'claude-sonnet-5-5', displayName: 'Default (recommended)' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
  { value: 'claude-opus-5', resolvedModel: 'claude-opus-5', displayName: 'Opus 5' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
  { value: 'claude-sonnet-5', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet 5' },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' },
  { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
  { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6' },
]);

test('parseModelList keeps entries with an id, once each', () => {
  const models = parseModelList([{ value: 'opus', displayName: 'Opus' }, { value: 'OPUS' }, { value: '' }, null, 'x', { displayName: 'no id' }]);
  assert.deepEqual(models, [{ id: 'opus', resolvedModel: undefined, displayName: 'Opus', description: undefined }]);
  assert.deepEqual(parseModelList(undefined), []);
});

test('isAlias tells aliases from pinned ids', () => {
  assert.ok(isAlias('opus'));
  assert.ok(isAlias('sonnet[1m]'));
  assert.ok(!isAlias('claude-opus-5'));
  assert.ok(!isAlias('claude-haiku-4-5-20251001'));
});

test('closestModel keeps a model that is still offered', () => {
  assert.equal(closestModel('opus', OFFERED), 'opus');
  assert.equal(closestModel('Claude-Opus-5', OFFERED), 'claude-opus-5');
  // The CLI does not list [1m] variants; the suffix stays.
  assert.equal(closestModel('sonnet[1m]', OFFERED), 'sonnet[1m]');
  assert.equal(closestModel('claude-sonnet-5-4[1m]', OFFERED), 'sonnet[1m]');
  assert.equal(closestModel('', OFFERED), undefined);
  assert.equal(closestModel('opus', []), undefined);
});

test('closestModel moves a pinned id to the nearest version of its family', () => {
  // Offered only through its alias.
  assert.equal(closestModel('claude-opus-5-5', OFFERED), 'opus');
  // 5.4 is nearer 5.5 (opus) than 5.0.
  assert.equal(closestModel('claude-opus-5-4', OFFERED), 'opus');
  assert.equal(closestModel('claude-opus-5-1', OFFERED), 'claude-opus-5');
  // A tie goes to the newer version.
  assert.equal(closestModel('claude-fable-5-15', [...OFFERED.filter((m) => !m.id.includes('fable')), { id: 'claude-fable-5-10' }, { id: 'claude-fable-5-20' }]), 'claude-fable-5-20');
  assert.equal(closestModel('claude-haiku-4-5', OFFERED), 'claude-haiku-4-5-20251001');
  assert.equal(closestModel('claude-haiku-3-5', OFFERED), 'claude-haiku-4-5-20251001');
  assert.equal(closestModel('claude-3-5-sonnet-20241022', OFFERED), 'claude-sonnet-5');
  assert.equal(closestModel('claude-opus-6-1', OFFERED), 'opus');
});

test('closestModel moves an alias that is no longer offered to the newest of its family', () => {
  const pinnedOnly = OFFERED.filter((m) => !isAlias(m.id));
  assert.equal(closestModel('opus', pinnedOnly), 'claude-opus-5');
  assert.equal(closestModel('fable[1m]', pinnedOnly), 'claude-fable-5-1[1m]');
});

test('closestModel prefers the same kind when an alias and a pinned id are the same version', () => {
  const both: AvailableModel[] = [{ id: 'opus', resolvedModel: 'claude-opus-5-5' }, { id: 'claude-opus-5-5' }];
  assert.equal(closestModel('claude-opus-5-4', both), 'claude-opus-5-5');
  assert.equal(closestModel('claude-opus-5-5', both), 'claude-opus-5-5');
});

test('closestModel falls back to the CLI default for an unknown family', () => {
  assert.equal(closestModel('mystery-model', OFFERED), 'default');
  assert.equal(closestModel('mystery-model', [{ id: 'haiku' }]), 'haiku');
});

test('describeFailure classifies context, sign-in and rate-limit errors', () => {
  assert.equal(describeFailure('API Error: Prompt is too long: 250000 tokens > 200000 maximum', 1).code, 'context-too-long');
  assert.equal(describeFailure('Invalid API key · Please run /login', 1).code, 'not-signed-in');
  assert.equal(describeFailure('429 rate limit exceeded', 1).code, 'rate-limited');
  assert.equal(describeFailure('something else', 2).code, undefined);
});

test('buildArgs adds --fallback-model only when it differs from the model', () => {
  const cli = new ClaudeCli({ binary: 'claude', safeMode: false, extraArgs: [], timeoutMs: 1000 });
  const args = cli.buildArgs({ systemPrompt: '', model: 'opus', fallbackModel: 'sonnet' }, '/tmp/x');
  assert.deepEqual(args.slice(args.indexOf('--fallback-model'), args.indexOf('--fallback-model') + 2), ['--fallback-model', 'sonnet']);
  const same = cli.buildArgs({ systemPrompt: '', model: 'opus', fallbackModel: 'opus' }, '/tmp/x');
  assert.ok(!same.includes('--fallback-model'));
});

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A ClaudeCli stand-in that records requests and answers from a function. */
function fakeClaude(answer: (req: ClaudeRequest) => ClaudeResponse): { cli: ClaudeCli; requests: ClaudeRequest[] } {
  const requests: ClaudeRequest[] = [];
  const cli = {
    binary: 'fake',
    run: async (req: ClaudeRequest) => {
      requests.push(req);
      return answer(req);
    },
    prepare: () => ({ dispose() {} }),
  } as unknown as ClaudeCli;
  return { cli, requests };
}

function repoWithChange(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-models-'));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
  return dir;
}

test('the final request carries the fallback model and reports token usage', async () => {
  const dir = repoWithChange();
  const { cli, requests } = fakeClaude(() => ({
    text: 'Add a second line',
    inputTokens: 900,
    outputTokens: 12,
    model: 'claude-sonnet-5-5',
    contextWindow: 1_000_000,
  }));
  const r = await generateCommitMessage({
    git: new Git('git', dir),
    claude: cli,
    settings: { ...baseSettings, fallbackModel: 'haiku' },
  });
  assert.equal(r.message, 'Add a second line');
  assert.equal(r.strategy, 'single');
  assert.equal(requests[0].fallbackModel, 'haiku');
  assert.equal(r.inputTokens, 900);
  assert.equal(r.outputTokens, 12);
  assert.equal(r.finalModel, 'claude-sonnet-5-5');
  assert.equal(r.reportedContextWindow, 1_000_000);
});

test('a context-window overflow on the single request falls back to group summaries', async () => {
  const dir = repoWithChange();
  let first = true;
  const { cli, requests } = fakeClaude((req) => {
    if (first) {
      first = false;
      throw new ClaudeError('too large', 'Prompt is too long', 'context-too-long');
    }
    return { text: req.model === 'haiku' ? '- adds a line' : 'Add a second line' };
  });
  const r = await generateCommitMessage({ git: new Git('git', dir), claude: cli, settings: baseSettings });
  assert.equal(r.strategy, 'chunked');
  assert.equal(r.message, 'Add a second line');
  assert.deepEqual(requests.map((q) => q.model), ['sonnet', 'haiku', 'sonnet']);
  assert.equal(r.finalModel, 'sonnet');
});
