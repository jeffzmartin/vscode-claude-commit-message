export type ChangeStatus =
  | 'A' // added
  | 'M' // modified
  | 'D' // deleted
  | 'R' // renamed
  | 'C' // copied
  | 'T' // type changed
  | 'U' // unmerged
  | '?' // untracked
  | 'X'; // unknown

export type OmitReason =
  | 'binary'
  | 'excluded-pattern'
  | 'generated'
  | 'too-large'
  | 'budget'
  | 'unavailable';

export interface FileChange {
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  /** Lines added; undefined for binary files. */
  additions?: number;
  /** Lines deleted; undefined for binary files. */
  deletions?: number;
  binary: boolean;
  /** Diff text that will be sent (possibly truncated). Empty when omitted. */
  patch: string;
  /** True when `patch` was cut short. */
  truncated: boolean;
  /** Why the content is not sent, if it is not. */
  omitted?: OmitReason;
}

export type ChangeMode = 'staged' | 'all';

export interface Changeset {
  mode: ChangeMode;
  files: FileChange[];
  /** Untracked files counted in `files` (mode 'all' only). */
  untrackedCount: number;
  /** No commit exists yet, so this will be the repository's initial commit. */
  initial: boolean;
}

export interface Settings {
  model: string;
  batchModel: string;
  /** Used when the main model is busy or unavailable; empty for none. */
  fallbackModel: string;
  effort: string;
  /** Context window planned for, in tokens (already resolved from the setting). */
  contextWindowTokens: number;
  safeMode: boolean;
  extraArgs: string[];
  conventionalCommits: 'auto' | 'always' | 'never';
  includeBody: 'auto' | 'always' | 'never';
  subjectMaxLength: number;
  language: string;
  customInstructions: string;
  includeUntracked: boolean;
  excludeContentPatterns: string[];
  /** Resolved budget for a single request (never 0). */
  singlePassMaxChars: number;
  chunkMaxChars: number;
  maxFileDiffChars: number;
  maxTotalDiffChars: number;
  concurrency: number;
  contextLines: number;
  recentCommitCount: number;
  timeoutSeconds: number;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CancelledError';
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new CancelledError();
  }
}
