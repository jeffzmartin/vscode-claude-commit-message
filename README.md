# Claude Git Commit Message

Claude writes your commit message with one click in the Source Control view.

- **No API key.** It uses your Claude subscription through the Claude Code CLI or Claude Desktop sign-in you already have. The extension stores no credentials.
- **Changesets of any size.** Thousands of files and very large diffs are summarized in parallel groups, so the message still covers the whole change.
- **Your repository's commit style.** It reads your recent commit subjects and your branch name, so it follows Conventional Commits, ticket prefixes and capitalization when your history does.

<!-- Record the demo with `npm run demo-gif -- <recording.mov>`, push images/demo.gif, then uncomment:
![Click the sparkle button in Source Control and the commit message streams into the box](images/demo.gif)
-->

## Install

- **VS Code:** [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=Ameva.claude-git-commit-message), or search for *Claude Git Commit Message* in the Extensions view.
- **Cursor, Windsurf, VSCodium and other VS Code-based editors:** [Open VSX](https://open-vsx.org/extension/Ameva/claude-git-commit-message).

You also need a Claude sign-in that the extension can use (see [Requirements](#requirements)).

## Use

1. Open the Source Control view.
2. Click the sparkle button (**Generate Commit Message with Claude**) in the view's title bar, or run the command from the Command Palette.
3. The message appears in the commit message box. Edit it if you like, then commit.

Which changes are described:

- If anything is staged, only the staged changes.
- If nothing is staged, all changes in the working tree, which is what VS Code commits in that case. Untracked files are included when `git.smartCommitChanges` is `all` (the VS Code default); see `claudeGitCommitMessage.includeUntracked`.

If the commit box already has text, it is sent to Claude as notes about the change ("fixes the login race on slow networks"), and the generated message replaces it. Click the button again while it runs to cancel.

## Models and context window

The status bar shows your preferred model (for example `haiku · high`). Click it to change:

- **Model**: the model that writes the message, picked from the models the Claude CLI offers your account. An alias (`sonnet`, `opus`, `haiku`, `fable`) always means the latest version; an id such as `claude-opus-5` stays on that version.
- **Batch model**: the model that summarizes groups of files when a changeset is too large for one request.
- **Fallback model**: used when the preferred model is busy, overloaded or unavailable (the CLI's `--fallback-model`).
- **Effort**: `--effort` for the final message.
- **Context window**: sets how much diff goes into one request (see below).

Other ways to get there: **Claude Git Commit: Select Preferred Model**, **Claude Git Commit: Model, Effort and Context Window...**, or the **...** menu of the Source Control view. To try a different model for one commit without changing your settings, use **Generate Commit Message with Model...** from that menu.

The model list comes from the Claude CLI and is reloaded each time VS Code starts (the last list is kept, so the pickers work offline). If a saved model is no longer offered, the closest version of the same model is used: a retired `claude-opus-5-4` becomes `opus` (5.5) rather than `claude-opus-5` (5.0), a tie goes to the newer version, and a `[1m]` suffix is kept. User settings are updated to the new model; workspace and folder settings are mapped the same way when read but their files are not rewritten. **Show Log** lists the models offered and any setting that was moved.

All of these settings can be set per workspace or per folder, so each repository can have its own preferred model.

### Context window

`claudeGitCommitMessage.contextWindow` decides how large a single request may be. With the default `singlePassMaxChars` of `0`, the budget is about a fifth of the window: 150,000 characters for 200K tokens and 600,000 for 1M tokens (capped so a request stays under 200K tokens). A larger window means more changesets are sent whole in one request, which gives the best messages, instead of being summarized in groups first.

- `auto` (default): the window the Claude CLI reports for the model. The extension learns it from the first request (or from **Check Claude CLI Setup**) and plans for 200K tokens until then. A model name ending in `[1m]`, such as `sonnet[1m]`, means 1M.
- `200k` or `1m`: a fixed window, for example to keep requests small and fast.

If a request is still too large for the model, the extension does not fail: it summarizes the changeset in groups and writes the message from the summaries.

**Show Log** lists the context window and budget used, and for each request the tokens in and out and which model answered.

## Requirements

One of the following, signed in to your Claude account:

- **Claude Code CLI** (`claude` on your PATH or in a common install folder), or
- the **Claude Code VS Code extension** (its bundled CLI is used), or
- **Claude Desktop** with Claude Code (its bundled CLI is used; macOS layout verified).

Run **Claude Git Commit: Check Claude CLI Setup** to confirm which CLI is found and that it is signed in. To use a specific binary, set `claudeGitCommitMessage.claudePath`.

## Large changesets

The extension is built for changesets of any size, including thousands of files:

- `git diff` output is streamed and split per file, so memory stays bounded.
- Lockfiles, minified files, source maps, binary files and files marked `linguist-generated` in `.gitattributes` are listed with their line counts, but their content is not sent.
- Each file's diff is capped (`maxFileDiffChars`). If the total is still over `maxTotalDiffChars`, the budget is shared fairly: small diffs are kept whole and large ones are trimmed equally. If even that is too much, the largest changes keep their content and the smallest become line counts only.
- With more than 250 files, the overview switches to per-directory totals plus the largest individual changes.
- If everything fits in the single-request budget (from `contextWindow`, or `singlePassMaxChars` if set), one request writes the message (default model `haiku`). Otherwise the files are split into as few groups of equal size as `chunkMaxChars` allows, along directory lines, and the groups are summarized in parallel (default model `haiku`, `concurrency` at a time), and the final message is written from the summaries. The message streams into the commit box as it is written, and the CLI that writes it is started while the changes are still being read.

## Message quality

The prompt asks for an imperative subject line within `subjectMaxLength`, and a wrapped body that explains what changed and why, grouped by area. It does not ask for a list of files. It also sends:

- the last `recentCommitCount` commit subjects, so the message matches your repository's style (Conventional Commits, ticket prefixes, capitalization);
- the branch name, so a ticket ID like `PAY-142` is included when your history does that;
- an instruction not to invent reasons, ticket numbers or test results.

Use `conventionalCommits`, `includeBody`, `language` and `customInstructions` to adjust the output.

## Settings

The settings are grouped in the same order in the Settings editor.

**Model**

| Setting | Default | Purpose |
| --- | --- | --- |
| `claudeGitCommitMessage.model` | `haiku` | Preferred model; writes the final message |
| `claudeGitCommitMessage.effort` | (CLI default) | `--effort` for the final message |
| `claudeGitCommitMessage.contextWindow` | `auto` | `auto` (reported by the CLI), `200k` or `1m` |
| `claudeGitCommitMessage.fallbackModel` | (none) | Model used when the preferred one is busy or unavailable |
| `claudeGitCommitMessage.batchModel` | `haiku` | Model that summarizes file groups for large changesets |
| `claudeGitCommitMessage.showModelInStatusBar` | `true` | Show the model in the status bar |

**Message**

| Setting | Default | Purpose |
| --- | --- | --- |
| `claudeGitCommitMessage.conventionalCommits` | `auto` | `auto` follows recent commits; `always` or `never` |
| `claudeGitCommitMessage.includeBody` | `auto` | `auto`, `always` or `never` |
| `claudeGitCommitMessage.subjectMaxLength` | `72` | Subject line limit |
| `claudeGitCommitMessage.language` | (English) | Language of the message |
| `claudeGitCommitMessage.customInstructions` | | Extra prompt instructions |
| `claudeGitCommitMessage.useInputBoxAsHint` | `true` | Send existing commit box text as notes |
| `claudeGitCommitMessage.recentCommitCount` | `10` | Commit subjects used as style examples |

**Changes**

| Setting | Default | Purpose |
| --- | --- | --- |
| `claudeGitCommitMessage.includeUntracked` | `auto` | Include untracked files when nothing is staged |
| `claudeGitCommitMessage.excludeContentPatterns` | lockfiles, `*.min.js`, … | Files listed without content |
| `claudeGitCommitMessage.contextLines` | `3` | Context lines per hunk |

**Large changesets**

| Setting | Default | Purpose |
| --- | --- | --- |
| `claudeGitCommitMessage.singlePassMaxChars` | `0` (from context window) | Upper size for a single request |
| `claudeGitCommitMessage.chunkMaxChars` | `150000` | Diff size per group for large changesets |
| `claudeGitCommitMessage.concurrency` | `8` | Parallel group summaries |
| `claudeGitCommitMessage.maxFileDiffChars` | `16000` | Per-file diff cap |
| `claudeGitCommitMessage.maxTotalDiffChars` | `800000` | Total diff budget |

**Claude CLI**

| Setting | Default | Purpose |
| --- | --- | --- |
| `claudeGitCommitMessage.claudePath` | (auto) | Path to the `claude` executable |
| `claudeGitCommitMessage.safeMode` | `true` | Run the CLI with `--safe-mode` (ignores your CLAUDE.md, hooks, plugins). Turn off if your sign-in depends on `~/.claude/settings.json`, such as Bedrock or Vertex settings |
| `claudeGitCommitMessage.timeoutSeconds` | `180` | Timeout per CLI call |
| `claudeGitCommitMessage.extraArgs` | `[]` | Extra CLI arguments |

## How it calls Claude

Each request runs:

```
claude -p --output-format json --tools "" --strict-mcp-config --no-session-persistence \
  --disable-slash-commands --system-prompt-file <tmp> --safe-mode --model <model> \
  [--fallback-model <model>] [--effort <level>]
```

The CLI runs in your temp folder, with no tools and no MCP servers. The diff goes in on stdin, and the CLI's own authentication is used: claude.ai sign-in from the CLI or Desktop app, `ANTHROPIC_API_KEY`, or a configured cloud provider. Your code is sent to Claude the same way as when you use Claude Code. Requests count against your Claude plan's usage.

**Show Log** (Command Palette: *Claude Git Commit: Show Log*) lists the CLI used, the strategy, and the size and timing of each request.

## Build from source

```sh
npm install
npm test          # unit tests + git integration tests
npm run e2e       # optional: live run against your Claude CLI
npm run package   # typecheck, test, bump the version, bundle, and build the .vsix
code --install-extension claude-git-commit-message-2026.12.1.vsix   # use the version just built
```

### Versioning

Versions are `yyyy.m.build`: the year, the month, and a build number that starts at 1 each month, for example `2026.12.1`, `2026.12.2`, then `2027.1.1`. The month has no leading zero (`2027.1.1`, not `2027.01.1`), because VS Code requires semver versions and semver does not allow leading zeros.

`npm run package` bumps the version in `package.json` and `package-lock.json` after the typecheck and tests pass, so each `.vsix` gets its own number. It uses your local date. `npm run version:next` shows the next version without changing anything. A version ending in `.0`, such as `2026.12.0`, means no build has been made yet that month.

### Publishing

The extension is published as `Ameva.claude-git-commit-message` to the VS Code Marketplace and to Open VSX, which Cursor, Windsurf and VSCodium install from.

1. One time only, set up both registries:
   - **Marketplace:** sign in with a Microsoft account and create the `Ameva` publisher at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage). Then, in [Azure DevOps](https://dev.azure.com) (create an organization if you have none), open *User settings → Personal access tokens* and create a token with *Organization* set to *All accessible organizations* and the *Marketplace (Manage)* scope.
   - **Open VSX:** create an [Eclipse Foundation account](https://accounts.eclipse.org/user/register) and add your GitHub username to it. Sign in to [open-vsx.org](https://open-vsx.org) with GitHub, sign the publisher agreement on your profile page, and create an access token under *Access Tokens*. Then run `npx ovsx create-namespace Ameva -p <token>`.
2. Run `npm run package` to build the `.vsix` for a new version.
3. Run `VSCE_PAT=<marketplace token> OVSX_PAT=<open vsx token> npm run publish`. This publishes the `.vsix` you just built to both registries. Use `npm run publish:marketplace` or `npm run publish:openvsx` to publish to only one.

Push the commit first: the Marketplace page loads README images from the GitHub repository.

### Demo GIF

The README's demo is `images/demo.gif`. To make it, record the Source Control view while you click the sparkle button and the message streams in (on macOS, press Cmd+Shift+5 and record a selected area). Then run:

```sh
npm run demo-gif -- ~/Desktop/recording.mov --from 1 --to 9
```

The command needs `ffmpeg`. It writes an 800px, 15 fps GIF; `--width` and `--fps` change those values. Push the GIF and uncomment the image line at the top of this README.
