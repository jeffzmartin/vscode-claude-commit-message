# Claude Commit Message

Generate a commit message for your changes with Claude, from the Source Control view. The extension uses your existing Claude sign-in through the Claude Code CLI: no API key, and no credentials stored by the extension.

## Use

1. Open the Source Control view.
2. Click the sparkle button (**Generate Commit Message with Claude**) in the view's title bar, or run the command from the Command Palette.
3. The message appears in the commit message box. Edit it if you like, then commit.

Which changes are described:

- If anything is staged, only the staged changes.
- If nothing is staged, all changes in the working tree, which is what VS Code commits in that case. Untracked files are included when `git.smartCommitChanges` is `all` (the VS Code default); see `claudeCommitMessage.includeUntracked`.

If the commit box already has text, it is sent to Claude as notes about the change ("fixes the login race on slow networks"), and the generated message replaces it. Click the button again while it runs to cancel.

## Models and context window

The status bar shows your preferred model (for example `haiku · high`). Click it to change:

- **Model**: the model that writes the message. Pick an alias (`sonnet`, `opus`, `haiku`, `fable`), which always means the latest version, a pinned id such as `claude-opus-5-5`, or type any name the Claude CLI accepts.
- **Batch model**: the model that summarizes groups of files when a changeset is too large for one request.
- **Fallback model**: used when the preferred model is busy, overloaded or unavailable (the CLI's `--fallback-model`).
- **Effort**: `--effort` for the final message.
- **Context window**: sets how much diff goes into one request (see below).

Other ways to get there: **Claude Commit: Select Preferred Model**, **Claude Commit: Model, Effort and Context Window...**, or the **...** menu of the Source Control view. To try a different model for one commit without changing your settings, use **Generate Commit Message with Model...** from that menu.

All of these settings can be set per workspace or per folder, so each repository can have its own preferred model.

### Context window

`claudeCommitMessage.contextWindow` decides how large a single request may be. With the default `singlePassMaxChars` of `0`, the budget is about a fifth of the window: 150,000 characters for 200K tokens and 600,000 for 1M tokens (capped so a request stays under 200K tokens). A larger window means more changesets are sent whole in one request, which gives the best messages, instead of being summarized in groups first.

- `auto` (default): the window the Claude CLI reports for the model. The extension learns it from the first request (or from **Check Claude CLI Setup**) and plans for 200K tokens until then. A model name ending in `[1m]`, such as `sonnet[1m]`, means 1M.
- `200k` or `1m`: a fixed window, for example to keep requests small and fast.

If a request is still too large for the model, the extension does not fail: it summarizes the changeset in groups and writes the message from the summaries.

**Show Log** lists the context window and budget used, and for each request the tokens in and out and which model answered.

## Requirements

One of the following, signed in to your Claude account:

- **Claude Code CLI** (`claude` on your PATH or in a common install folder), or
- the **Claude Code VS Code extension** (its bundled CLI is used), or
- **Claude Desktop** with Claude Code (its bundled CLI is used; macOS layout verified).

Run **Claude Commit: Check Claude CLI Setup** to confirm which CLI is found and that it is signed in. To use a specific binary, set `claudeCommitMessage.claudePath`.

## Large changesets

The extension is built for changesets of any size, including thousands of files:

- `git diff` output is streamed and split per file, so memory stays bounded.
- Lockfiles, minified files, source maps, binary files and files marked `linguist-generated` in `.gitattributes` are listed with their line counts, but their content is not sent.
- Each file's diff is capped (`maxFileDiffChars`). If the total is still over `maxTotalDiffChars`, the budget is shared fairly: small diffs are kept whole and large ones are trimmed equally. If even that is too much, the largest changes keep their content and the smallest become line counts only.
- With more than 250 files, the overview switches to per-directory totals plus the largest individual changes.
- If everything fits in the single-request budget (from `contextWindow`, or `singlePassMaxChars` if set), one request writes the message (default model `haiku`). Otherwise the files are split into groups along directory lines, each group is summarized in parallel (default model `haiku`, `concurrency` at a time), and the final message is written from the summaries. The message streams into the commit box as it is written, and the CLI that writes it is started while the changes are still being read.

## Message quality

The prompt asks for an imperative subject line within `subjectMaxLength`, and a wrapped body that explains what changed and why, grouped by area. It does not ask for a list of files. It also sends:

- the last `recentCommitCount` commit subjects, so the message matches your repository's style (Conventional Commits, ticket prefixes, capitalization);
- the branch name, so a ticket ID like `PAY-142` is included when your history does that;
- an instruction not to invent reasons, ticket numbers or test results.

Use `conventionalCommits`, `includeBody`, `language` and `customInstructions` to adjust the output.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `claudeCommitMessage.claudePath` | (auto) | Path to the `claude` executable |
| `claudeCommitMessage.model` | `haiku` | Preferred model; writes the final message |
| `claudeCommitMessage.batchModel` | `haiku` | Model that summarizes file groups for large changesets |
| `claudeCommitMessage.fallbackModel` | (none) | Model used when the preferred one is busy or unavailable |
| `claudeCommitMessage.effort` | (CLI default) | `--effort` for the final message |
| `claudeCommitMessage.contextWindow` | `auto` | `auto` (reported by the CLI), `200k` or `1m` |
| `claudeCommitMessage.showModelInStatusBar` | `true` | Show the model in the status bar |
| `claudeCommitMessage.safeMode` | `true` | Run the CLI with `--safe-mode` (ignores your CLAUDE.md, hooks, plugins). Turn off if your sign-in depends on `~/.claude/settings.json`, such as Bedrock or Vertex settings |
| `claudeCommitMessage.conventionalCommits` | `auto` | `auto` follows recent commits; `always` or `never` |
| `claudeCommitMessage.includeBody` | `auto` | `auto`, `always` or `never` |
| `claudeCommitMessage.subjectMaxLength` | `72` | Subject line limit |
| `claudeCommitMessage.language` | (English) | Language of the message |
| `claudeCommitMessage.customInstructions` | | Extra prompt instructions |
| `claudeCommitMessage.useInputBoxAsHint` | `true` | Send existing commit box text as notes |
| `claudeCommitMessage.includeUntracked` | `auto` | Include untracked files when nothing is staged |
| `claudeCommitMessage.excludeContentPatterns` | lockfiles, `*.min.js`, … | Files listed without content |
| `claudeCommitMessage.singlePassMaxChars` | `0` (from context window) | Upper size for a single request |
| `claudeCommitMessage.chunkMaxChars` | `80000` | Diff size per group for large changesets |
| `claudeCommitMessage.maxFileDiffChars` | `16000` | Per-file diff cap |
| `claudeCommitMessage.maxTotalDiffChars` | `800000` | Total diff budget |
| `claudeCommitMessage.concurrency` | `4` | Parallel group summaries |
| `claudeCommitMessage.contextLines` | `3` | Context lines per hunk |
| `claudeCommitMessage.recentCommitCount` | `10` | Commit subjects used as style examples |
| `claudeCommitMessage.timeoutSeconds` | `180` | Timeout per CLI call |
| `claudeCommitMessage.extraArgs` | `[]` | Extra CLI arguments |

## How it calls Claude

Each request runs:

```
claude -p --output-format json --tools "" --strict-mcp-config --no-session-persistence \
  --disable-slash-commands --system-prompt-file <tmp> --safe-mode --model <model> \
  [--fallback-model <model>] [--effort <level>]
```

The CLI runs in your temp folder, with no tools and no MCP servers. The diff goes in on stdin, and the CLI's own authentication is used: claude.ai sign-in from the CLI or Desktop app, `ANTHROPIC_API_KEY`, or a configured cloud provider. Your code is sent to Claude the same way as when you use Claude Code. Requests count against your Claude plan's usage.

**Show Log** (Command Palette: *Claude Commit: Show Log*) lists the CLI used, the strategy, and the size and timing of each request.

## Build from source

```sh
npm install
npm test          # unit tests + git integration tests
npm run e2e       # optional: live run against your Claude CLI
npm run package   # typecheck, test, bundle, and build the .vsix
code --install-extension claude-commit-message-0.1.0.vsix
```
