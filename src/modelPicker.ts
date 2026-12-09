import * as vscode from 'vscode';
import {
  AvailableModel,
  BUILTIN_MODELS,
  ContextWindow,
  EFFORT_LEVELS,
  closestModel,
  contextWindowTokens,
  formatTokens,
  isAlias,
} from './core/models';
import type { API } from './gitApi';

export const SECTION = 'claudeGitCommitMessage';

/** The workspace folder settings apply to: the active editor's, else the first. */
export function currentScope(): vscode.Uri | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder = (active && vscode.workspace.getWorkspaceFolder(active)) || vscode.workspace.workspaceFolders?.[0];
  return folder?.uri;
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SECTION, currentScope());
}

export type ModelSetting = 'model' | 'batchModel' | 'fallbackModel';

const MODEL_SETTING_LABEL: Record<ModelSetting, string> = {
  model: 'model that writes the commit message',
  batchModel: 'model that summarizes file groups (large changesets)',
  fallbackModel: 'fallback model (used when the main model is busy)',
};

// Context windows the CLI reported, by model setting value, kept across sessions.
const WINDOWS_KEY = 'reportedContextWindows';
let store: vscode.Memento | undefined;
let refreshStatusBar: () => void = () => undefined;

// The models the Claude CLI last listed, kept across sessions and reloaded at each start.
const MODELS_KEY = 'availableModels';

interface StoredModels {
  models: AvailableModel[];
  /** When the CLI listed them (ms since epoch). */
  listedAt: number;
}

/** The models to offer: the list the CLI last reported, or the built-in one until it has. */
export function offeredModels(): { models: AvailableModel[]; fromCli: boolean } {
  const stored = store?.get<StoredModels>(MODELS_KEY);
  return stored?.models?.length ? { models: stored.models, fromCli: true } : { models: BUILTIN_MODELS, fromCli: false };
}

/**
 * The model to use for a saved setting: itself if the CLI still offers it,
 * otherwise the closest one it does offer. Unchanged until the CLI has
 * listed its models, and for an empty value.
 */
export function resolveModel(value: string): string {
  const { models, fromCli } = offeredModels();
  return (fromCli && closestModel(value, models)) || value;
}

const MODEL_DEFAULTS: Record<ModelSetting, string> = { model: 'haiku', batchModel: 'haiku', fallbackModel: '' };

/** A model setting as it will be used: trimmed, defaulted, and mapped to a model the CLI offers. */
export function modelSetting(c: vscode.WorkspaceConfiguration, key: ModelSetting): string {
  const value = c.get<string>(key, MODEL_DEFAULTS[key]).trim() || MODEL_DEFAULTS[key];
  return value && resolveModel(value);
}

const MODEL_SETTINGS: ModelSetting[] = ['model', 'batchModel', 'fallbackModel'];

/**
 * Save the list the CLI just reported and move each model setting in user
 * settings that it no longer offers to the closest one it does. Workspace
 * and folder values are left in their files (they may be committed) and are
 * mapped the same way when read. Returns a line per setting changed.
 */
export async function setOfferedModels(models: AvailableModel[]): Promise<string[]> {
  if (!store || models.length === 0) {
    return [];
  }
  await store.update(MODELS_KEY, { models, listedAt: Date.now() } satisfies StoredModels);
  const changes: string[] = [];
  const c = vscode.workspace.getConfiguration(SECTION);
  for (const key of MODEL_SETTINGS) {
    const saved = c.inspect<string>(key)?.globalValue;
    if (typeof saved !== 'string' || !saved.trim()) {
      continue;
    }
    const closest = resolveModel(saved.trim());
    if (closest !== saved) {
      await c.update(key, closest, vscode.ConfigurationTarget.Global);
      changes.push(`${key}: ${saved} is no longer offered by the Claude CLI; changed to ${closest}.`);
    }
  }
  refreshStatusBar();
  return changes;
}

export function reportedWindow(model: string): number | undefined {
  return store?.get<Record<string, number>>(WINDOWS_KEY, {})[model];
}

/** Remember the window the CLI reported for `model`, used by the "auto" context window. */
export async function rememberWindow(model: string, tokens: number | undefined): Promise<void> {
  if (!store || !tokens || reportedWindow(model) === tokens) {
    return;
  }
  await store.update(WINDOWS_KEY, { ...store.get<Record<string, number>>(WINDOWS_KEY, {}), [model]: tokens });
  refreshStatusBar();
}

function windowFor(setting: ContextWindow, model: string): string {
  const tokens = formatTokens(contextWindowTokens(setting, model, reportedWindow(model)));
  const source =
    setting !== 'auto' ? '' : /\[1m\]\s*$/i.test(model) ? ', from [1m]' : reportedWindow(model) ? ', reported by the CLI' : ', until the CLI reports one';
  return `${tokens} tokens${source}`;
}
const NONE = '$(circle-slash) None';

interface ModelItem extends vscode.QuickPickItem {
  value?: string;
}

/**
 * Ask for a model. Returns the chosen alias or id, '' for "None" (fallback
 * only), or undefined if the user cancelled.
 */
export async function pickModel(setting: ModelSetting, current: string, title?: string): Promise<string | undefined> {
  const items: ModelItem[] = [];
  if (setting === 'fallbackModel') {
    items.push({ label: NONE, value: '', description: current ? undefined : 'current' });
  }
  const { models, fromCli } = offeredModels();
  const selected = current && resolveModel(current);
  const groups: [string, AvailableModel[]][] = [
    ['Aliases (always the latest version)', models.filter((m) => isAlias(m.id))],
    ['Specific versions', models.filter((m) => !isAlias(m.id))],
  ];
  for (const [heading, group] of groups) {
    if (!group.length) {
      continue;
    }
    items.push({ label: heading, kind: vscode.QuickPickItemKind.Separator });
    for (const m of group) {
      const name = m.displayName && m.displayName.toLowerCase() !== m.id.toLowerCase() ? m.displayName : undefined;
      items.push({
        label: m.id === selected?.replace(/\[1m\]\s*$/i, '') ? `$(check) ${m.id}` : m.id,
        description: [name, m.description].filter(Boolean).join(' · ') || undefined,
        value: m.id,
      });
    }
  }

  const pick = await vscode.window.showQuickPick(items, {
    title: title ?? `Claude Git Commit: ${MODEL_SETTING_LABEL[setting]}`,
    placeHolder:
      (selected ? `Current: ${selected}` : 'Choose a model') +
      (fromCli ? '' : " (built-in list; the Claude CLI's own list loads when VS Code starts)"),
    matchOnDescription: true,
  });
  return pick?.value;
}

/** Write a setting at the most specific level it is already set (folder, workspace), otherwise in user settings. */
async function update(key: string, value: unknown): Promise<string> {
  const c = config();
  const inspected = c.inspect(key);
  const [target, where] =
    inspected?.workspaceFolderValue !== undefined && currentScope()
      ? [vscode.ConfigurationTarget.WorkspaceFolder, 'folder settings']
      : inspected?.workspaceValue !== undefined
        ? [vscode.ConfigurationTarget.Workspace, 'workspace settings']
        : [vscode.ConfigurationTarget.Global, 'user settings'];
  await c.update(key, value, target);
  return where;
}

export async function selectModel(setting: ModelSetting = 'model'): Promise<void> {
  const saved = config().get<string>(setting, '').trim();
  const current = saved && resolveModel(saved);
  const chosen = await pickModel(setting, current);
  if (chosen === undefined || chosen === saved) {
    return;
  }
  // An empty model or batch model means the default, so remove the value. An
  // empty fallback is written as '' so it also overrides a less specific level.
  const where = await update(setting, setting === 'fallbackModel' ? chosen : chosen || undefined);
  vscode.window.setStatusBarMessage(`Claude Git Commit: ${setting} set to ${chosen || 'none'} (${where})`, 4000);
}

async function selectEffort(): Promise<void> {
  const current = config().get<string>('effort', '');
  const pick = await vscode.window.showQuickPick(
    EFFORT_LEVELS.map((e) => ({
      label: e === current ? `$(check) ${e || 'CLI default'}` : e || 'CLI default',
      description: e === 'low' ? 'fastest' : e === 'max' ? 'slowest, most thorough' : undefined,
      value: e,
    })),
    { title: 'Claude Git Commit: effort for the final message', placeHolder: `Current: ${current || 'CLI default'}` },
  );
  if (pick && pick.value !== current) {
    await update('effort', pick.value);
  }
}

async function selectContextWindow(): Promise<void> {
  const current = config().get<ContextWindow>('contextWindow', 'auto');
  const options: { value: ContextWindow; label: string; detail: string }[] = [
    { value: 'auto', label: 'Auto', detail: 'The window the Claude CLI reports for the model (200K until it has reported one)' },
    { value: '200k', label: '200K tokens', detail: 'Standard window. Larger changesets are summarized in groups sooner.' },
    { value: '1m', label: '1M tokens', detail: 'Send much larger changesets in one request. Needs a model and plan with the 1M window.' },
  ];
  const pick = await vscode.window.showQuickPick(
    options.map((o) => ({ ...o, label: o.value === current ? `$(check) ${o.label}` : o.label })),
    { title: 'Claude Git Commit: context window', placeHolder: 'Sets how much diff goes into a single request' },
  );
  if (pick && pick.value !== current) {
    await update('contextWindow', pick.value);
  }
}

/** One menu for all model-related settings, used by the status bar item. */
export async function configure(): Promise<void> {
  const c = config();
  const model = modelSetting(c, 'model');
  const windowSetting = c.get<ContextWindow>('contextWindow', 'auto');
  const items: (vscode.QuickPickItem & { run: () => Promise<void> })[] = [
    { label: '$(sparkle) Model', description: model, run: () => selectModel('model') },
    { label: '$(layers) Batch model', description: modelSetting(c, 'batchModel'), run: () => selectModel('batchModel') },
    { label: '$(debug-step-over) Fallback model', description: modelSetting(c, 'fallbackModel') || 'none', run: () => selectModel('fallbackModel') },
    { label: '$(dashboard) Effort', description: c.get<string>('effort', '') || 'CLI default', run: selectEffort },
    {
      label: '$(symbol-ruler) Context window',
      description: `${windowSetting} (${windowFor(windowSetting, model)})`,
      run: selectContextWindow,
    },
    {
      label: '$(gear) All settings…',
      run: async () => {
        await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${extensionId}`);
      },
    },
  ];
  const pick = await vscode.window.showQuickPick(items, { title: 'Claude Git Commit Message', placeHolder: 'Change a setting' });
  await pick?.run();
}

let extensionId = 'local.claude-git-commit-message';
let hasRepository = () => false;

/** Show the status bar item only while a git repository is open. */
export function watchRepositories(context: vscode.ExtensionContext, api: API): void {
  hasRepository = () => api.repositories.length > 0;
  context.subscriptions.push(
    api.onDidOpenRepository(() => refreshStatusBar()),
    api.onDidCloseRepository(() => refreshStatusBar()),
  );
  refreshStatusBar();
}

/** Status bar item showing the current model; click to change model settings. */
export function createStatusBar(context: vscode.ExtensionContext): void {
  extensionId = context.extension.id;
  store = context.globalState;
  const item = vscode.window.createStatusBarItem(`${SECTION}.status`, vscode.StatusBarAlignment.Right, 100);
  item.name = 'Claude Git Commit Message';
  item.command = `${SECTION}.configure`;
  const refresh = () => {
    const c = config();
    if (!c.get<boolean>('showModelInStatusBar', true) || !hasRepository()) {
      item.hide();
      return;
    }
    const model = modelSetting(c, 'model');
    const effort = c.get<string>('effort', '');
    const windowSetting = c.get<ContextWindow>('contextWindow', 'auto');
    const window = windowFor(windowSetting, model);
    item.text = `$(sparkle) ${model}${effort ? ` · ${effort}` : ''}`;
    const tip = new vscode.MarkdownString(
      [
        '**Claude Git Commit Message**',
        '',
        `Model: \`${model}\``,
        `Batch model: \`${modelSetting(c, 'batchModel')}\``,
        `Fallback model: ${modelSetting(c, 'fallbackModel') ? `\`${modelSetting(c, 'fallbackModel')}\`` : 'none'}`,
        `Effort: ${effort || 'CLI default'}`,
        `Context window: ${window}`,
        '',
        'Click to change.',
      ].join('  \n'),
    );
    item.tooltip = tip;
    item.show();
  };
  refresh();
  refreshStatusBar = refresh;
  context.subscriptions.push(
    item,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) {
        refresh();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    // In a multi-root workspace each folder can have its own model.
    vscode.window.onDidChangeActiveTextEditor(refresh),
  );
}
