/** A model the Claude CLI offers, as its `initialize` reply lists it. */
export interface AvailableModel {
  /** What to pass as --model: an alias such as "opus" or a full id such as "claude-opus-5". */
  id: string;
  /** The model id an alias currently stands for. */
  resolvedModel?: string;
  displayName?: string;
  description?: string;
}

/**
 * Used until the Claude CLI has reported its own list. Values from this list
 * are never rewritten: only a list the CLI reported moves a setting to the
 * closest model.
 */
export const BUILTIN_MODELS: AvailableModel[] = [
  { id: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest and cheapest (recommended)' },
  { id: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Fast and capable' },
  { id: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Strongest everyday model' },
  { id: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'Most capable, slowest' },
];

/** Read the `models` array of the CLI's `initialize` reply; entries without an id are skipped. */
export function parseModelList(raw: unknown): AvailableModel[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const seen = new Set<string>();
  const models: AvailableModel[] = [];
  for (const m of raw) {
    const id = m && typeof m === 'object' ? str((m as { value?: unknown }).value) : undefined;
    if (!id || seen.has(id.toLowerCase())) {
      continue;
    }
    seen.add(id.toLowerCase());
    const o = m as { resolvedModel?: unknown; displayName?: unknown; description?: unknown };
    models.push({ id, resolvedModel: str(o.resolvedModel), displayName: str(o.displayName), description: str(o.description) });
  }
  return models;
}

/** True for an alias that always means the latest version ("opus"), false for a pinned id ("claude-opus-5-5"). */
export function isAlias(id: string): boolean {
  return !/\d/.test(id.replace(/\[1m\]\s*$/i, ''));
}

interface ModelVersion {
  family: string;
  /** major * 1000 + minor; Infinity for an alias with nothing to resolve it. */
  version: number;
}

/**
 * Family and version from a model name: "claude-opus-5-5" is opus 5.5,
 * "claude-haiku-4-5-20251001" haiku 4.5, "claude-3-5-sonnet-20241022"
 * sonnet 3.5, and a bare alias ("opus") the family with no version.
 */
function parseVersion(name: string): ModelVersion | undefined {
  const parts = name
    .toLowerCase()
    .replace(/\[1m\]\s*$/, '')
    .split(/[-._\s]+/)
    .filter(Boolean);
  const family = parts.find((p) => /^[a-z]+$/.test(p) && p !== 'claude' && p !== 'default' && p !== 'latest');
  if (!family) {
    return undefined;
  }
  // One- or two-digit parts are the version; longer ones are dates.
  const nums = parts.filter((p) => /^\d{1,2}$/.test(p)).map(Number);
  return { family, version: nums.length ? nums[0] * 1000 + (nums[1] ?? 0) : Infinity };
}

function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && a.toLowerCase() === b.toLowerCase();
}

/**
 * The model in `available` closest to `prior`, for when the list is reloaded
 * and the saved model may no longer be offered. In order: the same name; a
 * model whose alias currently resolves to it; the same family at the nearest
 * version (newer wins a tie, and an alias stays an alias where it can); the
 * CLI's default. A "[1m]" suffix is kept. Undefined when the list or `prior`
 * is empty.
 */
export function closestModel(prior: string, available: AvailableModel[]): string | undefined {
  const name = prior.trim();
  if (!name || available.length === 0) {
    return undefined;
  }
  const exact = available.find((m) => sameName(m.id, name));
  if (exact) {
    return exact.id;
  }
  // The CLI does not list "[1m]" variants; match the model and keep the suffix.
  const suffix = name.match(/\[1m\]\s*$/i)?.[0];
  if (suffix) {
    const base = closestBase(name.slice(0, -suffix.length), available);
    return base === 'default' ? base : `${base}[1m]`;
  }
  return closestBase(name, available);
}

function closestBase(base: string, available: AvailableModel[]): string {
  const baseMatch = available.find((m) => sameName(m.id, base));
  if (baseMatch) {
    return baseMatch.id;
  }
  const sameModel = available.filter((m) => sameName(m.resolvedModel, base));
  if (sameModel.length) {
    // Prefer an entry of the same kind (pinned or alias) as the saved one.
    return (sameModel.find((m) => isAlias(m.id) === isAlias(base)) ?? sameModel[0]).id;
  }
  const wanted = parseVersion(base);
  if (wanted) {
    const candidates = available
      .map((m) => {
        // The family comes from the id itself, so "default" is not a candidate.
        const own = parseVersion(m.id);
        const resolved = m.resolvedModel ? parseVersion(m.resolvedModel) : undefined;
        const fromName = m.displayName ? parseVersion(m.displayName) : undefined;
        const version = [own, resolved, fromName].find((v) => v && Number.isFinite(v.version))?.version ?? Infinity;
        return own && own.family === wanted.family ? { m, version } : undefined;
      })
      .filter((c): c is { m: AvailableModel; version: number } => c !== undefined);
    if (candidates.length) {
      const distance = (v: number) =>
        Number.isFinite(wanted.version) ? (Number.isFinite(v) ? Math.abs(v - wanted.version) : Infinity) : Number.isFinite(v) ? -v : 0;
      candidates.sort(
        (a, b) =>
          distance(a.version) - distance(b.version) ||
          (Number.isFinite(b.version) ? b.version : 1e9) - (Number.isFinite(a.version) ? a.version : 1e9) ||
          Number(isAlias(b.m.id) === isAlias(base)) - Number(isAlias(a.m.id) === isAlias(base)),
      );
      return candidates[0].m.id;
    }
  }
  return (available.find((m) => m.id.toLowerCase() === 'default') ?? available[0]).id;
}

export const EFFORT_LEVELS = ['', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ContextWindow = 'auto' | '200k' | '1m';

const WINDOW_TOKENS: Record<Exclude<ContextWindow, 'auto'>, number> = {
  '200k': 200_000,
  '1m': 1_000_000,
};

/**
 * Context window to plan for. "auto" uses 1M when the model name ends in
 * "[1m]", otherwise the window the CLI last reported for this model
 * (`reported`), and the standard 200K until it has reported one.
 */
export function contextWindowTokens(setting: ContextWindow, model: string, reported?: number): number {
  if (setting !== 'auto') {
    return WINDOW_TOKENS[setting] ?? WINDOW_TOKENS['200k'];
  }
  if (/\[1m\]\s*$/i.test(model)) {
    return WINDOW_TOKENS['1m'];
  }
  return reported && reported > 0 ? reported : WINDOW_TOKENS['200k'];
}

/**
 * Prompt characters allowed per context-window token for a single request.
 * At roughly 3.5 characters per token this uses about a fifth of the window,
 * which leaves room for the system prompt, thinking and the reply, and keeps
 * requests quick. 200K tokens gives 150,000 characters, the old fixed default.
 */
const CHARS_PER_WINDOW_TOKEN = 0.75;

/**
 * Upper limit for a derived budget: about 170K tokens, so a request stays
 * under 200K tokens, above which long-context pricing or plan limits can apply.
 */
const MAX_DERIVED_CHARS = 600_000;

/** The single-request budget: the configured value, or one derived from the context window when 0. */
export function singlePassBudget(configuredChars: number, windowTokens: number): number {
  if (configuredChars > 0) {
    return configuredChars;
  }
  return Math.min(Math.round(windowTokens * CHARS_PER_WINDOW_TOKEN), MAX_DERIVED_CHARS);
}

/**
 * Whether the model id the CLI reported (such as "claude-sonnet-5-5") is the
 * model a setting names, either exactly or by alias ("sonnet", "sonnet[1m]").
 */
export function namesModel(reportedId: string, name: string): boolean {
  const id = reportedId.toLowerCase();
  const n = name.toLowerCase().replace(/\[1m\]\s*$/, '').trim();
  return n !== '' && (id === n || id.includes(n));
}

/** Rough token estimate for log lines; real counts come back from the CLI. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3.5);
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(n >= 100_000 || n % 1000 === 0 ? 0 : 1)}K`;
  }
  return String(n);
}
