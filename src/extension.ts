import * as path from 'path';
import * as vscode from 'vscode';
import { ClaudeCli, ClaudeError, LocatedBinary, locateClaude } from './core/claude';
import { Git } from './core/git';
import { ContextWindow, contextWindowTokens, formatTokens, namesModel, singlePassBudget } from './core/models';
import { NoChangesError, generateCommitMessage } from './core/pipeline';
import { CancelledError, Logger, Settings } from './core/types';
import type { API, GitExtension, Repository } from './gitApi';
import {
  SECTION,
  configure,
  createStatusBar,
  currentScope,
  modelSetting,
  pickModel,
  rememberWindow,
  reportedWindow,
  selectModel,
  setOfferedModels,
  watchRepositories,
} from './modelPicker';

let output: vscode.LogOutputChannel;
const running = new Map<string, vscode.CancellationTokenSource>();
/** Last message generated per repository, so it is not sent back as user notes. */
const lastGenerated = new Map<string, string>();

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Claude Git Commit Message', { log: true });
  context.subscriptions.push(
    output,
    command('generate', (arg?: unknown) => generate(context, arg)),
    command('generateWithModel', async (arg?: unknown) => {
      const current = modelSetting(vscode.workspace.getConfiguration(SECTION, currentScope()), 'model');
      const model = await pickModel('model', current, 'Claude Git Commit: generate once with model (settings unchanged)');
      if (model) {
        await generate(context, arg, model);
      }
    }),
    command('selectModel', () => selectModel('model')),
    command('configure', () => configure()),
    command('checkSetup', () => checkSetup(context)),
    command('showLog', () => output.show()),
  );
  createStatusBar(context);
  // Reloaded at every start, so the pickers offer what the CLI offers today.
  void loadModelList(context);
  getGitApi()
    .then((api) => watchRepositories(context, api))
    // Only the status bar depends on this; generate reports the same failure when run.
    .catch((e) => logger.warn(`Git API unavailable, status bar item stays hidden: ${errorText(e)}`));
}

/**
 * Record the context window the CLI reported, under the model setting it
 * belongs to. Skipped when the fallback model answered, since the window is
 * then the fallback's.
 */
async function rememberReportedWindow(settings: Settings, answered: string | undefined, tokens: number | undefined): Promise<void> {
  const byFallback =
    !!answered &&
    settings.fallbackModel !== '' &&
    namesModel(answered, settings.fallbackModel) &&
    !namesModel(answered, settings.model);
  if (!byFallback) {
    await rememberWindow(settings.model, tokens);
  }
}

/**
 * Ask the Claude CLI which models it offers, save the list for the pickers,
 * and move model settings it no longer offers to the closest one it does.
 * Failures are logged only: the last list (or the built-in one) stays.
 */
async function loadModelList(context: vscode.ExtensionContext): Promise<void> {
  try {
    const located = await findClaude(context);
    if (!located) {
      logger.warn('Claude CLI not found; the model list was not refreshed.');
      return;
    }
    const c = vscode.workspace.getConfiguration(SECTION);
    const claude = new ClaudeCli({
      binary: located.path,
      safeMode: c.get('safeMode', true),
      extraArgs: c.get<string[]>('extraArgs', []),
      timeoutMs: 60_000,
      log: logger,
    });
    const models = await claude.listModels();
    logger.info(`The Claude CLI offers ${models.length} models: ${models.map((m) => m.id).join(', ')}`);
    for (const change of await setOfferedModels(models)) {
      logger.info(change);
      vscode.window.setStatusBarMessage(`$(sparkle) Claude Git Commit: ${change}`, 8000);
    }
  } catch (e) {
    logFailure('Could not load the model list from the Claude CLI; keeping the last one', e);
  }
}

export function deactivate(): void {
  for (const cts of running.values()) {
    cts.cancel();
  }
}

const logger: Logger = {
  info: (m) => output.info(m),
  warn: (m) => output.warn(m),
  error: (m) => output.error(m),
};

/**
 * Settings for one repository: folder-level settings in a multi-root
 * workspace apply. `modelOverride` replaces the model for a single run.
 */
function readSettings(scope?: vscode.Uri, modelOverride?: string): Settings {
  const c = vscode.workspace.getConfiguration(SECTION, scope);
  const untracked = c.get<'auto' | 'always' | 'never'>('includeUntracked', 'auto');
  const gitConfig = vscode.workspace.getConfiguration('git', scope);
  const model = modelOverride?.trim() || modelSetting(c, 'model');
  const windowTokens = contextWindowTokens(c.get<ContextWindow>('contextWindow', 'auto'), model, reportedWindow(model));
  // VS Code's smart commit includes untracked files only with these defaults.
  const smartCommitIncludesUntracked =
    gitConfig.get<string>('smartCommitChanges', 'all') === 'all' &&
    gitConfig.get<string>('untrackedChanges', 'mixed') === 'mixed';
  return {
    model,
    batchModel: modelSetting(c, 'batchModel'),
    fallbackModel: modelSetting(c, 'fallbackModel'),
    effort: c.get('effort', ''),
    contextWindowTokens: windowTokens,
    safeMode: c.get('safeMode', true),
    extraArgs: c.get<string[]>('extraArgs', []),
    conventionalCommits: c.get('conventionalCommits', 'auto'),
    includeBody: c.get('includeBody', 'auto'),
    subjectMaxLength: c.get('subjectMaxLength', 72),
    language: c.get('language', ''),
    customInstructions: c.get('customInstructions', ''),
    includeUntracked: untracked === 'always' || (untracked === 'auto' && smartCommitIncludesUntracked),
    excludeContentPatterns: c.get<string[]>('excludeContentPatterns', []),
    singlePassMaxChars: singlePassBudget(c.get('singlePassMaxChars', 0), windowTokens),
    chunkMaxChars: c.get('chunkMaxChars', 150000),
    maxFileDiffChars: c.get('maxFileDiffChars', 16000),
    maxTotalDiffChars: c.get('maxTotalDiffChars', 800000),
    concurrency: c.get('concurrency', 8),
    contextLines: c.get('contextLines', 3),
    recentCommitCount: c.get('recentCommitCount', 10),
    timeoutSeconds: c.get('timeoutSeconds', 180),
  };
}

async function getGitApi(): Promise<API> {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!ext) {
    throw new Error('The built-in Git extension is not available.');
  }
  const exports = ext.isActive ? ext.exports : await ext.activate();
  if (!exports.enabled) {
    throw new Error('The built-in Git extension is disabled (git.enabled is false).');
  }
  const api = exports.getAPI(1);
  if (api.state !== 'initialized') {
    // Repositories are still being discovered; wait briefly.
    await new Promise<void>((resolve) => {
      const sub = api.onDidChangeState((st) => {
        if (st === 'initialized') {
          sub.dispose();
          resolve();
        }
      });
      setTimeout(() => {
        sub.dispose();
        resolve();
      }, 10000);
    });
  }
  return api;
}

/**
 * Text in the commit box worth sending as notes: not our own previous output,
 * and without git's "#" comment lines (from commit templates or merge messages).
 */
function userNotesFrom(value: string, repoKey: string): string | undefined {
  if (!value.trim() || value === lastGenerated.get(repoKey)) {
    return undefined;
  }
  const text = value
    .split('\n')
    .filter((l) => !l.startsWith('#'))
    .join('\n')
    .trim();
  return text || undefined;
}

/** Work out which repository the command is for. */
async function pickRepository(api: API, arg: unknown): Promise<Repository | undefined> {
  // From the SCM title bar VS Code passes the SourceControl, which has rootUri.
  const rootUri = (arg as { rootUri?: vscode.Uri } | undefined)?.rootUri;
  if (rootUri instanceof vscode.Uri) {
    const repo = api.getRepository(rootUri);
    if (repo) {
      return repo;
    }
  }
  if (api.repositories.length === 1) {
    return api.repositories[0];
  }
  if (api.repositories.length === 0) {
    return undefined;
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active) {
    const repo = api.getRepository(active);
    if (repo) {
      return repo;
    }
  }
  const pick = await vscode.window.showQuickPick(
    api.repositories.map((r) => ({ label: path.basename(r.rootUri.fsPath), description: r.rootUri.fsPath, repo: r })),
    { placeHolder: 'Choose a repository to generate a commit message for' },
  );
  return pick?.repo;
}

async function findClaude(context: vscode.ExtensionContext): Promise<LocatedBinary | undefined> {
  const configured = vscode.workspace.getConfiguration(SECTION).get<string>('claudePath', '').trim();
  const claudeCodeExt = vscode.extensions.getExtension('anthropic.claude-code');
  return locateClaude({
    configuredPath: configured || undefined,
    bundledExtensionDirs: claudeCodeExt ? [claudeCodeExt.extensionPath] : [],
    // Our own install folder sits next to other extensions; the Claude Code
    // extension may be installed there even if it is disabled.
    extensionRoots: [path.dirname(context.extensionPath)],
  });
}

async function makeClaude(context: vscode.ExtensionContext, settings: Settings): Promise<ClaudeCli | undefined> {
  const located = await findClaude(context);
  if (!located) {
    const configured = vscode.workspace.getConfiguration(SECTION).get<string>('claudePath', '').trim();
    const message = configured
      ? `Claude CLI not found at "${configured}" (setting claudeGitCommitMessage.claudePath).`
      : 'Claude CLI not found. Install Claude Code (https://claude.com/claude-code) or Claude Desktop and sign in, or set claudeGitCommitMessage.claudePath.';
    logger.error(message);
    const choice = await vscode.window.showErrorMessage(message, 'Open Settings');
    if (choice) {
      await vscode.commands.executeCommand('workbench.action.openSettings', `${SECTION}.claudePath`);
    }
    return undefined;
  }
  logger.info(`Using Claude CLI from ${located.source}: ${located.path}`);
  return new ClaudeCli({
    binary: located.path,
    safeMode: settings.safeMode,
    extraArgs: settings.extraArgs,
    timeoutMs: settings.timeoutSeconds * 1000,
    log: logger,
  });
}

async function generate(context: vscode.ExtensionContext, arg: unknown, modelOverride?: string): Promise<void> {
  let api: API;
  try {
    api = await getGitApi();
  } catch (e) {
    logFailure('Git API unavailable', e);
    void vscode.window.showErrorMessage(errorText(e));
    return;
  }
  const repo = await pickRepository(api, arg);
  if (!repo) {
    if (api.repositories.length === 0) {
      logger.warn('No git repository is open.');
      void vscode.window.showWarningMessage('No git repository is open.');
    }
    return;
  }

  const key = repo.rootUri.toString();
  const existing = running.get(key);
  if (existing) {
    // Clicking again while running cancels the current run.
    existing.cancel();
    return;
  }

  // Register the run before any await so a quick second click cancels it.
  const cts = new vscode.CancellationTokenSource();
  running.set(key, cts);
  const abort = new AbortController();
  cts.token.onCancellationRequested(() => abort.abort());
  const initialValue = repo.inputBox.value;
  const preview = new InputBoxPreview(repo.inputBox, initialValue);
  const userNotes = vscode.workspace.getConfiguration(SECTION, repo.rootUri).get('useInputBoxAsHint', true)
    ? userNotesFrom(initialValue, key)
    : undefined;

  const started = Date.now();
  try {
    const settings = readSettings(repo.rootUri, modelOverride);
    const claude = await makeClaude(context, settings);
    if (!claude || abort.signal.aborted) {
      return;
    }
    logger.info(
      `--- Generating commit message for ${repo.rootUri.fsPath} with ${settings.model}` +
        `${modelOverride ? ' (one-off)' : ''}${settings.effort ? `, effort ${settings.effort}` : ''}` +
        `${settings.fallbackModel ? `, fallback ${settings.fallbackModel}` : ''}`,
    );
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Claude (${settings.model})`,
        cancellable: true,
      },
      async (progress, token) => {
        token.onCancellationRequested(() => cts.cancel());
        return vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl }, () =>
          generateCommitMessage({
            git: new Git(api.git.path, repo.rootUri.fsPath),
            claude,
            settings,
            userNotes,
            signal: abort.signal,
            log: logger,
            progress: (message) => progress.report({ message }),
            onMessageText: (text) => preview.show(text),
          }),
        );
      },
    );
    preview.stop();
    if (!result.message) {
      throw new Error('Claude returned an empty message.');
    }
    // Do not silently overwrite text the user typed while we were working.
    if (repo.inputBox.value && preview.userEdited()) {
      const choice = await vscode.window.showInformationMessage(
        'The commit message box changed while Claude was working. Replace it?',
        'Replace',
        'Copy to Clipboard',
      );
      if (choice === 'Copy to Clipboard') {
        await vscode.env.clipboard.writeText(result.message);
        return;
      }
      if (choice !== 'Replace') {
        return;
      }
    }
    repo.inputBox.value = result.message;
    lastGenerated.set(key, result.message);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    logger.info(
      `Done in ${seconds}s: ${result.strategy}, ${result.requests} request(s), ` +
        `${result.changeset.files.length} file(s) (${result.changeset.mode}), message by ${result.finalModel}` +
        (result.reportedContextWindow ? ` (context window ${formatTokens(result.reportedContextWindow)})` : '') +
        (result.inputTokens ? `, ${formatTokens(result.inputTokens)} tokens in / ${formatTokens(result.outputTokens)} out` : '') +
        (result.costUsd ? `, API-equivalent cost $${result.costUsd.toFixed(4)}` : ''),
    );
    vscode.window.setStatusBarMessage(`$(sparkle) Commit message by ${result.finalModel} in ${seconds}s`, 6000);
    // The message is in the box: from here on a failure must not be reported as a failed generation.
    await bestEffort('Saving the reported context window', () =>
      rememberReportedWindow(settings, result.finalModel, result.reportedContextWindow),
    );
    await bestEffort('Showing the Source Control view', () => vscode.commands.executeCommand('workbench.view.scm'));
  } catch (e) {
    preview.restore();
    if (e instanceof CancelledError || abort.signal.aborted) {
      logger.info('Cancelled.');
      return;
    }
    if (e instanceof NoChangesError) {
      logger.info('No changes to describe.');
      void vscode.window.showInformationMessage('No changes to describe: stage some changes or modify files first.');
      return;
    }
    logFailure('Commit message generation failed', e);
    const choice = await vscode.window.showErrorMessage(`Commit message generation failed: ${errorText(e)}`, 'Show Log');
    if (choice) {
      output.show();
    }
  } finally {
    preview.stop();
    running.delete(key);
    cts.dispose();
  }
}

/**
 * Shows the message in the commit box while it is being written. Updates are
 * batched, and stop for good once the user types in the box, so their text is
 * never overwritten.
 */
class InputBoxPreview {
  private shown?: string;
  private pending?: string;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly box: { value: string },
    private readonly initialValue: string,
  ) {}

  /** The box holds something other than its starting text or our preview. */
  userEdited(): boolean {
    const v = this.box.value;
    return v !== this.initialValue && v !== this.shown;
  }

  show(text: string): void {
    if (this.stopped || !text) {
      return;
    }
    this.pending = text;
    this.timer ??= setTimeout(() => this.flush(), 50);
  }

  /** No more updates; a pending one is dropped. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  /** After a failure or cancellation: put back the starting text if the box still shows a preview. */
  restore(): void {
    this.stop();
    if (this.shown !== undefined && this.box.value === this.shown) {
      this.box.value = this.initialValue;
    }
  }

  private flush(): void {
    this.timer = undefined;
    if (this.stopped || this.pending === undefined) {
      return;
    }
    if (this.userEdited()) {
      this.stop();
      return;
    }
    this.box.value = this.pending;
    this.shown = this.pending;
    this.pending = undefined;
  }
}

async function checkSetup(context: vscode.ExtensionContext): Promise<void> {
  const settings = readSettings(vscode.workspace.workspaceFolders?.[0]?.uri);
  try {
    const claude = await makeClaude(context, settings);
    if (!claude) {
      return;
    }
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Claude: checking CLI and sign-in…' },
      () =>
        claude.run({
          systemPrompt: 'Reply with exactly the word: OK',
          prompt: 'Health check.',
          // The main model, so a mistyped or unavailable model name shows up here.
          model: settings.model,
        }),
    );
    const answered = r.model || settings.model;
    // The check itself passed; failing to save the window must not turn it into "check failed".
    await bestEffort('Saving the reported context window', () => rememberReportedWindow(settings, r.model, r.contextWindow));
    const windowNote = r.contextWindow
      ? `Its context window is ${formatTokens(r.contextWindow)} tokens.`
      : `Planning for a ${formatTokens(settings.contextWindowTokens)}-token context window.`;
    logger.info(`Setup check OK (${r.durationMs}ms) with ${answered}: ${r.text.trim()}`);
    void vscode.window.showInformationMessage(
      `Claude CLI works and is signed in (${claude.binary}). Model ${answered} answered in ` +
        `${((r.durationMs ?? 0) / 1000).toFixed(1)}s. ${windowNote}`,
    );
  } catch (e) {
    logFailure('Claude CLI check failed', e);
    const choice = await vscode.window.showErrorMessage(`Claude CLI check failed: ${errorText(e)}`, 'Show Log');
    if (choice) {
      output.show();
    }
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Log a failure in full: the message, ClaudeError details, and for anything
 * unexpected (a bug such as a TypeError, or a git failure) the stack trace.
 * The user-facing popup shows only errorText(e).
 */
/**
 * Register a command so that anything its handler throws is logged in full
 * and shown, instead of surfacing only as VS Code's generic command error
 * (which never reaches our log). Handlers that report their own failures
 * still do; this is the safety net for everything else.
 */
function command(name: string, handler: (...args: any[]) => unknown): vscode.Disposable {
  const id = `${SECTION}.${name}`;
  return vscode.commands.registerCommand(id, async (...args: unknown[]) => {
    try {
      return await handler(...args);
    } catch (e) {
      if (e instanceof CancelledError) {
        return undefined;
      }
      logFailure(`Command ${id} failed`, e);
      const choice = await vscode.window.showErrorMessage(`Claude Git Commit: ${errorText(e)}`, 'Show Log');
      if (choice) {
        output.show();
      }
      return undefined;
    }
  });
}

/** Run a step whose failure should be logged as a warning, never reported as the operation failing. */
async function bestEffort(what: string, step: () => PromiseLike<unknown>): Promise<void> {
  try {
    await step();
  } catch (e) {
    logger.warn(`${what} failed: ${errorText(e)}`);
    if (e instanceof Error && e.stack) {
      logger.warn(e.stack);
    }
  }
}

function logFailure(context: string, e: unknown): void {
  logger.error(`${context}: ${errorText(e)}`);
  if (e instanceof ClaudeError) {
    if (e.details) {
      logger.error(e.details);
    }
    return;
  }
  if (e instanceof NoChangesError || e instanceof CancelledError) {
    return;
  }
  if (e instanceof Error && e.stack) {
    logger.error(e.stack);
  }
}
