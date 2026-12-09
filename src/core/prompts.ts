import { Changeset, FileChange, Settings } from './types';

export interface RepoContext {
  branch?: string;
  recentSubjects: string[];
  /** No commit exists yet: this message is for the repository's initial commit. */
  initialCommit?: boolean;
  /** Text the user already typed into the commit box. */
  userNotes?: string;
}

const STATUS_LABEL: Record<string, string> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type changed',
  U: 'unmerged',
  '?': 'new (untracked)',
  X: 'changed',
};

const OMIT_LABEL: Record<string, string> = {
  binary: 'binary',
  'excluded-pattern': 'content omitted: lockfile/minified/excluded',
  generated: 'content omitted: generated',
  'too-large': 'content omitted: too large',
  budget: 'content omitted: size budget',
  unavailable: 'content unavailable',
};

/** Files listed individually in the overview before switching to per-directory totals. */
const MAX_LISTED_FILES = 250;

export function churn(f: FileChange): number {
  return (f.additions ?? 0) + (f.deletions ?? 0);
}

export function fileLine(f: FileChange): string {
  const name = f.oldPath && f.oldPath !== f.path ? `${f.oldPath} -> ${f.path}` : f.path;
  const parts: string[] = [];
  if (f.binary) {
    parts.push('binary');
  } else if (f.additions !== undefined || f.deletions !== undefined) {
    parts.push(`+${f.additions ?? 0} -${f.deletions ?? 0}`);
  }
  if (f.omitted && f.omitted !== 'binary') {
    parts.push(OMIT_LABEL[f.omitted]);
  } else if (f.truncated) {
    parts.push('diff truncated');
  }
  return `${STATUS_LABEL[f.status] ?? f.status}: ${name}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

/** A compact description of the whole changeset that scales to thousands of files. */
export function renderOverview(cs: Changeset): string {
  const files = cs.files;
  const adds = files.reduce((s, f) => s + (f.additions ?? 0), 0);
  const dels = files.reduce((s, f) => s + (f.deletions ?? 0), 0);
  const counts = new Map<string, number>();
  for (const f of files) {
    counts.set(f.status, (counts.get(f.status) ?? 0) + 1);
  }
  const countText = [...counts.entries()].map(([s, n]) => `${n} ${STATUS_LABEL[s] ?? s}`).join(', ');
  const scope =
    cs.mode === 'staged'
      ? 'staged changes (only these will be committed)'
      : 'all working-tree changes (nothing is staged, so everything will be committed)';

  const lines = [
    `Scope: ${scope}`,
    ...(cs.initial ? ["History: none yet; this will be the repository's initial commit, so every file is new."] : []),
    `Totals: ${files.length} file(s), +${adds} -${dels} lines; ${countText}`,
    '',
  ];

  if (files.length <= MAX_LISTED_FILES) {
    lines.push('Files:', ...files.map((f) => `- ${fileLine(f)}`));
    return lines.join('\n');
  }

  // Too many files to list: show per-directory totals plus the largest changes.
  lines.push('Changes by directory:');
  const dirs = new Map<string, { n: number; adds: number; dels: number; statuses: Map<string, number> }>();
  for (const f of files) {
    const d = dirKey(f.path);
    const e = dirs.get(d) ?? { n: 0, adds: 0, dels: 0, statuses: new Map() };
    e.n++;
    e.adds += f.additions ?? 0;
    e.dels += f.deletions ?? 0;
    e.statuses.set(f.status, (e.statuses.get(f.status) ?? 0) + 1);
    dirs.set(d, e);
  }
  const sortedDirs = [...dirs.entries()].sort((a, b) => b[1].adds + b[1].dels - (a[1].adds + a[1].dels));
  for (const [d, e] of sortedDirs.slice(0, 120)) {
    const st = [...e.statuses.entries()].map(([s, n]) => `${n} ${STATUS_LABEL[s] ?? s}`).join(', ');
    lines.push(`- ${d}: ${e.n} file(s), +${e.adds} -${e.dels} (${st})`);
  }
  if (sortedDirs.length > 120) {
    lines.push(`- ... and ${sortedDirs.length - 120} more directories`);
  }
  lines.push('', `Largest ${Math.min(150, files.length)} file changes:`);
  const largest = [...files].sort((a, b) => churn(b) - churn(a)).slice(0, 150);
  lines.push(...largest.map((f) => `- ${fileLine(f)}`));
  return lines.join('\n');
}

function dirKey(p: string): string {
  const parts = p.split('/');
  if (parts.length <= 1) {
    return '(root)';
  }
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/') + '/';
}

export function renderContext(ctx: RepoContext): string {
  const parts: string[] = [];
  if (ctx.branch) {
    parts.push(`Current branch: ${ctx.branch}`);
  }
  if (ctx.initialCommit) {
    parts.push(
      'This is the initial commit of this repository: there is no earlier history, and every file is new.',
      'Write it as an initial commit. The subject should say what the project is or does as a whole, for example "Initial commit: CLI for syncing photo libraries" (keep to the subject-line rules, including any Conventional Commits requirement). If there is a body, outline the main components and features of the project. Do not describe the change as adding individual files.',
    );
  } else if (ctx.recentSubjects.length) {
    parts.push('Recent commit subjects in this repository (newest first, for style only):');
    parts.push(...ctx.recentSubjects.map((s) => `- ${s}`));
  }
  return parts.join('\n');
}

export function finalSystemPrompt(s: Settings): string {
  const rules: string[] = [
    'You write git commit messages for a developer. You are given an overview of the changes and either the diffs themselves or summaries of them.',
    '',
    'Output ONLY the commit message text. No preamble, no explanation, no Markdown code fences, no quotation marks around it.',
    '',
    'Subject line:',
    `- At most ${s.subjectMaxLength} characters, imperative mood ("Add", "Fix", "Refactor"; not "Added" or "Adds"), no trailing period.`,
    '- Say what the change accomplishes overall, specifically. Never write vague subjects like "Update files", "Various changes" or "Fix bug".',
    '- When the changeset contains several unrelated changes, name the most significant one and mention the others in the body.',
  ];

  switch (s.conventionalCommits) {
    case 'always':
      rules.push(
        '- Use the Conventional Commits format: type(scope): subject. Types: feat, fix, refactor, perf, docs, test, build, ci, chore, style, revert. The scope is optional; use a short module or area name when one clearly applies. Mark breaking changes with "!" after the type/scope and a "BREAKING CHANGE:" footer.',
      );
      break;
    case 'never':
      rules.push('- Do not use Conventional Commits type prefixes such as "feat:" or "fix:".');
      break;
    default:
      rules.push(
        '- Match the conventions visible in the recent commit subjects (Conventional Commits prefixes, scopes, capitalization, ticket references). If there are no recent commits or no clear convention, write a plain imperative subject.',
      );
  }

  rules.push('', 'Body:');
  switch (s.includeBody) {
    case 'never':
      rules.push('- Write the subject line only. No body.');
      break;
    case 'always':
      rules.push(...bodyRules());
      break;
    default:
      rules.push(
        '- Omit the body for small, self-explanatory changes (for example a typo fix or a one-line change).',
        ...bodyRules(),
      );
  }

  rules.push(
    '',
    'Accuracy:',
    '- Describe only what the input shows. Do not invent reasons, issue numbers, ticket IDs or results of testing.',
    '- If the branch name contains a ticket ID (such as ABC-123) and the recent commits reference tickets, include it in the same way they do.',
    '- Diffs marked as truncated or omitted are incomplete; rely on the file list and line counts for those files and do not guess at details.',
    '- If the user supplied notes about the change, treat them as the most reliable statement of intent and reflect them.',
  );

  rules.push('', `Write the message in ${s.language.trim() || 'English'}.`);
  if (s.customInstructions.trim()) {
    rules.push('', 'Additional instructions from the user (follow these):', s.customInstructions.trim());
  }
  return rules.join('\n');
}

function bodyRules(): string[] {
  return [
    '- Separate the body from the subject with one blank line. Wrap lines at 72 characters.',
    '- Explain what changed and why, at the level a reviewer needs: behavior changes, new features, fixes, API or schema changes, configuration and dependency changes, notable refactors.',
    '- For several distinct changes, use a short "- " bullet list grouped by area. Do not list every file, and do not restate the diff line by line.',
    '- Call out breaking changes, migrations and required follow-up steps explicitly.',
  ];
}

export function finalUserPrompt(args: {
  context: RepoContext;
  overview: string;
  diffs?: string;
  summaries?: string[];
}): string {
  const parts: string[] = [];
  parts.push('<repository_context>', renderContext(args.context), '</repository_context>', '');
  if (args.context.userNotes?.trim()) {
    parts.push('<user_notes>', args.context.userNotes.trim(), '</user_notes>', '');
  }
  parts.push('<change_overview>', args.overview, '</change_overview>', '');
  if (args.diffs !== undefined) {
    parts.push('<diffs>', args.diffs, '</diffs>', '');
  }
  if (args.summaries?.length) {
    parts.push(
      '<change_summaries>',
      'The changeset was too large to show in full. Each summary below covers one group of files.',
      '',
      ...args.summaries.map((s, i) => `## Group ${i + 1}\n${s.trim()}\n`),
      '</change_summaries>',
      '',
    );
  }
  parts.push('Write the commit message now.');
  return parts.join('\n');
}

export const CHUNK_SYSTEM_PROMPT = [
  'You summarize one part of a large git changeset. Another step will combine your summary with others to write a single commit message, so be factual and dense.',
  '',
  'Output a short Markdown bullet list (no heading, no preamble):',
  '- One bullet per logical change, describing its purpose and effect, not the line-level edits. Name the key functions, classes, endpoints, config keys or dependencies involved.',
  '- Group related files into one bullet. Mention file names only when it helps.',
  '- Note breaking changes, removed functionality, bug fixes, new dependencies, migrations, and test-only or docs-only changes as such.',
  '- Keep it under 200 words. Do not speculate beyond what the diff shows. Diffs marked truncated are incomplete.',
].join('\n');

export function chunkUserPrompt(args: {
  overview: string;
  fileList: string;
  diffs: string;
  index: number;
  total: number;
  userNotes?: string;
}): string {
  const parts = [
    `This is group ${args.index} of ${args.total}.`,
    '',
    '<whole_changeset_overview>',
    args.overview,
    '</whole_changeset_overview>',
    '',
  ];
  if (args.userNotes?.trim()) {
    parts.push('<user_notes>', args.userNotes.trim(), '</user_notes>', '');
  }
  parts.push(
    '<files_in_this_group>',
    args.fileList,
    '</files_in_this_group>',
    '',
    '<diffs>',
    args.diffs,
    '</diffs>',
    '',
    'Summarize the changes in this group.',
  );
  return parts.join('\n');
}

export const MERGE_SYSTEM_PROMPT = [
  'You merge several summaries of parts of one git changeset into a single summary, which will be used to write a commit message.',
  '',
  'Output a Markdown bullet list (no heading, no preamble). Combine duplicates, group related changes, keep the most significant changes first, and keep every distinct notable change (breaking changes, fixes, new features, dependency or config changes). Stay under 300 words. Do not add anything the summaries do not say.',
].join('\n');

export function mergeUserPrompt(summaries: string[]): string {
  return [
    '<summaries>',
    ...summaries.map((s, i) => `## Part ${i + 1}\n${s.trim()}\n`),
    '</summaries>',
    '',
    'Merge these into one summary.',
  ].join('\n');
}

/**
 * Clean up model output into a commit message: remove code fences, a leading
 * "Commit message:" label, wrapping quotes, and stray whitespace.
 */
export function cleanMessage(raw: string): string {
  let s = raw.replace(/\r\n/g, '\n').trim();
  const fenced = /^```[\w-]*\n([\s\S]*?)\n```$/.exec(s);
  if (fenced) {
    s = fenced[1].trim();
  }
  s = s.replace(/^(?:\*\*)?commit message:?(?:\*\*)?\s*\n+/i, '');
  if (/^(["'`])[\s\S]*\1$/.test(s) && !s.slice(1, -1).includes(s[0])) {
    s = s.slice(1, -1).trim();
  }
  // Collapse 3+ blank lines and strip trailing spaces per line.
  s = s
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}
