# Changelog

## Unreleased

- Large changesets are about twice as fast. Files are summarized in fewer, larger groups of equal size (`chunkMaxChars` now defaults to 150,000), and up to 8 at a time (`concurrency` now defaults to 8), so the default total diff budget is summarized in one round instead of three or four. A summary takes about as long to write whatever its group's size, so fewer groups also means less waiting and fewer requests. On a 95-file, 800,000-character changeset, generation went from 14.8s to 8.0s. Settings you changed yourself are kept.

## 2026.12.1

- Available on the VS Code Marketplace and on Open VSX (for Cursor, Windsurf and VSCodium), under the MIT license.
- Removed the button inside the commit message box. VS Code shows that menu only to extensions it allowlists, so the button never appeared in a normal install, and VS Code logged an error at every startup. Use the sparkle button in the Source Control title bar.
- Versions now use `yyyy.m.build` (for example `2026.12.1`). `npm run package` bumps the build number, which starts at 1 each month.
- The model pickers list the models the Claude CLI offers your account, reloaded each time VS Code starts, instead of a fixed list with free text. If a saved model is no longer offered, the closest version of the same model is used (and saved in user settings).
- Settings are grouped (Model, Message, Changes, Large changesets, Claude CLI) and ordered by how often they are changed, in the Settings editor and in the README.
- The default model is now `haiku`, which writes messages noticeably faster. Set `claudeGitCommitMessage.model` to `sonnet` to go back.
- The message appears in the commit box while it is being written. If you type in the box meanwhile, the preview stops and your text is kept; if generation fails or is cancelled, the box gets its original text back.
- The Claude CLI for the final message now starts while the changes are still being read, so its startup time no longer adds to the wait. The CLI is driven through `--input-format stream-json` / `--output-format stream-json`.
- Preferred model picker: **Select Preferred Model** command and a status bar item that shows the model and opens a menu for model, batch model, fallback model, effort and context window.
- **Generate Commit Message with Model...** writes one message with another model without changing settings.
- New `fallbackModel` setting, passed to the CLI as `--fallback-model` for the final message.
- New `contextWindow` setting (`auto`, `200k`, `1m`). `auto` uses the window the CLI reports for the model. `singlePassMaxChars` now defaults to `0`, which derives the single-request budget from the window (150,000 characters for 200K tokens, as before; 600,000 for 1M, capped so a request stays under 200K tokens).
- If a single request is too large for the model's context window, the changeset is summarized in groups instead of failing.
- The log shows token counts, the model that answered, and the context window for each run.
- Settings are read per repository, so folder settings in a multi-root workspace apply.
- **Check Claude CLI Setup** now tests the preferred model, so a mistyped model name shows up there.
- Initial commit of a repository: Claude is told there is no history yet, so it writes a message that describes the project instead of listing added files. When recent commit subjects are turned off, the prompt no longer claims the repository has no commits.

## 0.1.0

- First release: generate commit messages from staged changes (or all changes when nothing is staged) using the local Claude Code CLI and your existing sign-in.
- Large changesets are summarized in parallel groups before the final message is written.
