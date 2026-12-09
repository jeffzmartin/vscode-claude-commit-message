import * as vscode from 'vscode';
import { ContextWindow, EFFORT_LEVELS, MODEL_CHOICES, contextWindowTokens, formatTokens } from './core/models';
import type { API } from './gitApi';

export const SECTION = 'claudeCommitMessage';

/** The workspace folder settings apply to: the active editor's, else the first. */
export function currentScope(): vscode.Uri | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder = (active && vscode.workspace.getWorkspaceFolder(active)) || vscode.workspace.workspaceFolders?.[0];
  return folder?.uri;
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SECTION, currentScope());
}

type ModelSetting = 'model' | 'batchModel' | 'fallbackModel';

const MODEL_SETTING_LABEL: Record<ModelSetting, string> = {
  model: 'model that writes the commit message',
  batchModel: 'model that summarizes file groups (large changesets)',
  fallbackModel: 'fallback model (used when the main model is busy)',
};

const CUSTOM = '$(edit) Enter a model name or id…';

// Context windows the CLI reported, by model setting value, kept across sessions.
const WINDOWS_KEY = 'reportedContextWindows';
let store: vscode.Memento | undefined;
let refreshStatusBar: () => void = () => undefined;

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
  items.push({ label: 'Aliases (always the latest version)', kind: vscode.QuickPickItemKind.Separator });
  for (const [i, m] of MODEL_CHOICES.entries()) {
    if (i > 0 && m.id.startsWith('claude-') && !MODEL_CHOICES[i - 1].id.startsWith('claude-')) {
      items.push({ label: 'Pinned versions', kind: vscode.QuickPickItemKind.Separator });
    }
    items.push({
      label: m.id === current ? `$(check) ${m.id}` : m.id,
      description: m.description,
      value: m.id,
    });
  }
  const known = MODEL_CHOICES.some((m) => m.id === current);
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  if (current && !known) {
    items.push({ label: `$(check) ${current}`, description: 'current (custom)', value: current });
  }
  items.push({ label: CUSTOM });

  const pick = await vscode.window.showQuickPick(items, {
    title: title ?? `Claude Commit: ${MODEL_SETTING_LABEL[setting]}`,
    placeHolder: current ? `Current: ${current}` : 'Choose a model',
    matchOnDescription: true,
  });
  if (!pick) {
    return undefined;
  }
  if (pick.label === CUSTOM) {
    const typed = await vscode.window.showInputBox({
      title: `Claude Commit: ${MODEL_SETTING_LABEL[setting]}`,
      prompt: 'Any model alias or full model id the Claude CLI accepts, for example "sonnet[1m]" or "claude-opus-5-5".',
      value: current,
      validateInput: (v) => (/\s/.test(v.trim()) ? 'Model names have no spaces.' : undefined),
    });
    return typed === undefined ? undefined : typed.trim();
  }
  return pick.value;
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
  const current = config().get<string>(setting, '').trim();
  const chosen = await pickModel(setting, current);
  if (chosen === undefined || chosen === current) {
    return;
  }
  // An empty model or batch model means the default, so remove the value. An
  // empty fallback is written as '' so it also overrides a less specific level.
  const where = await update(setting, setting === 'fallbackModel' ? chosen : chosen || undefined);
  vscode.window.setStatusBarMessage(`Claude Commit: ${setting} set to ${chosen || 'none'} (${where})`, 4000);
}

async function selectEffort(): Promise<void> {
  const current = config().get<string>('effort', '');
  const pick = await vscode.window.showQuickPick(
    EFFORT_LEVELS.map((e) => ({
      label: e === current ? `$(check) ${e || 'CLI default'}` : e || 'CLI default',
      description: e === 'low' ? 'fastest' : e === 'max' ? 'slowest, most thorough' : undefined,
      value: e,
    })),
    { title: 'Claude Commit: effort for the final message', placeHolder: `Current: ${current || 'CLI default'}` },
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
    { title: 'Claude Commit: context window', placeHolder: 'Sets how much diff goes into a single request' },
  );
  if (pick && pick.value !== current) {
    await update('contextWindow', pick.value);
  }
}

/** One menu for all model-related settings, used by the status bar item. */
export async function configure(): Promise<void> {
  const c = config();
  const model = c.get<string>('model', 'sonnet') || 'sonnet';
  const windowSetting = c.get<ContextWindow>('contextWindow', 'auto');
  const items: (vscode.QuickPickItem & { run: () => Promise<void> })[] = [
    { label: '$(sparkle) Model', description: model, run: () => selectModel('model') },
    { label: '$(layers) Batch model', description: c.get<string>('batchModel', 'haiku') || 'haiku', run: () => selectModel('batchModel') },
    { label: '$(debug-step-over) Fallback model', description: c.get<string>('fallbackModel', '') || 'none', run: () => selectModel('fallbackModel') },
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
  const pick = await vscode.window.showQuickPick(items, { title: 'Claude Commit Message', placeHolder: 'Change a setting' });
  await pick?.run();
}

let extensionId = 'local.claude-commit-message';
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
  item.name = 'Claude Commit Message';
  item.command = `${SECTION}.configure`;
  const refresh = () => {
    const c = config();
    if (!c.get<boolean>('showModelInStatusBar', true) || !hasRepository()) {
      item.hide();
      return;
    }
    const model = c.get<string>('model', 'sonnet') || 'sonnet';
    const effort = c.get<string>('effort', '');
    const windowSetting = c.get<ContextWindow>('contextWindow', 'auto');
    const window = windowFor(windowSetting, model);
    item.text = `$(sparkle) ${model}${effort ? ` · ${effort}` : ''}`;
    const tip = new vscode.MarkdownString(
      [
        '**Claude Commit Message**',
        '',
        `Model: \`${model}\``,
        `Batch model: \`${c.get<string>('batchModel', 'haiku') || 'haiku'}\``,
        `Fallback model: ${c.get<string>('fallbackModel', '') ? `\`${c.get<string>('fallbackModel')}\`` : 'none'}`,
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
