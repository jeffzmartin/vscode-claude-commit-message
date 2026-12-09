/** Models offered in the pickers. Any other alias or full model id can still be typed in. */
export interface ModelChoice {
  id: string;
  description: string;
}

export const MODEL_CHOICES: ModelChoice[] = [
  { id: 'sonnet', description: 'Latest Sonnet: fast and capable (recommended)' },
  { id: 'opus', description: 'Latest Opus: strongest everyday model' },
  { id: 'haiku', description: 'Latest Haiku: fastest and cheapest' },
  { id: 'fable', description: 'Latest Fable: most capable, slowest' },
  { id: 'claude-sonnet-5-5', description: 'Claude Sonnet 5.5 (pinned)' },
  { id: 'claude-opus-5-5', description: 'Claude Opus 5.5 (pinned)' },
  { id: 'claude-haiku-5-5', description: 'Claude Haiku 5.5 (pinned)' },
  { id: 'claude-fable-5-2', description: 'Claude Fable 5.2 (pinned)' },
];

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
