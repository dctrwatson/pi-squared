# π²

Repository for [Pi](https://buildwithpi.ai/) skills, extensions, and system prompts.

Requires Pi 1.5.0 or newer and Node.js 22.19.0 or newer.

## Validation

Run `npm run check` to apply safe Biome fixes, reject lint warnings and errors,
and check TypeScript. Biome checks `extensions/**/*.ts`, `skills/**/*.ts`,
`biome.json`, `package.json`, and `tsconfig.json`.
Run `npm run test:quick` for the extension quick suite. Run `npm test` for all
extension and skill tests.

See the [production audit gate](docs/production-audit.md),
[model context map](docs/model-context.md), and
[bundle-loader reference](docs/bundle-loader.md). Profiles that must validate a role
before native input can use the [startup fence helper](docs/startup-fence.md).

## System prompts

- [**sre-writer**](system-prompts/sre-writer.md) — A distinguished SRE and technical document writer. Run `pi-sre-writer` from your document directory; it accepts Pi options and prompts.

## Skills

- [**address-pr-feedback**](skills/address-pr-feedback/SKILL.md) — Handles GitHub PR feedback end-to-end: reviews comments and inline threads, makes or plans the appropriate changes, and posts replies on GitHub.
- [**drive-pi-via-rex**](skills/drive-pi-via-rex/SKILL.md) — Starts or attaches to an interactive Pi worker in Rex, sends prompts, and collects replies.
- [**publish-pr**](skills/publish-pr/SKILL.md) — Creates PRs, publishes branch changes, or edits requested PR text. Cleans local `pi:` checkpoints before a push; branch-only updates preserve PR text and metadata.
- [**pdc-incident-note**](skills/pdc-incident-note/SKILL.md) — Adds a note to a PagerDuty incident with `pdc`.

## Manual skills

These skills are not in the package skill list. Load them explicitly or attach them to a persona.

- [**go-code-review**](manual-skills/go-code-review/SKILL.md) — Adds Go-specific concurrency, domain-type, compatibility, and style guidance to the reviewer persona.

## Subagent personas

- [**worker**](extensions/subagents/personas/worker.md) — Executes bounded implementation and production tasks with explicit ownership.
- [**reviewer**](extensions/subagents/personas/reviewer.md) — Reviews implementation changes for correctness and regressions.
- [**explorer**](extensions/subagents/personas/explorer.md) — Finds and organizes relevant evidence with citations; leaves interpretation to the primary agent.
- [**test-analyst**](extensions/subagents/personas/test-analyst.md) — Analyzes behavior and test coverage, running focused tests when useful.
- [**doc-auditor**](extensions/subagents/personas/doc-auditor.md) — Audits repository and code documentation against the implementation.

## Extensions

Repository-defined Pi harness tools use `snake_case` inputs. Their result details include `ok` and `tool`. Recoverable failures also include `error.code` and `error.message`.

- [**subagents**](extensions/subagents/README.md) — Runs Pi-only asynchronous subagent sessions with separate conversation context, shared host authority, normal Pi tool access, bundled agent tools and sleep prevention, selectable lifetimes, explicit blocker handoffs, and human controls.
- [**qa**](extensions/qa.ts) — Extracts questions from assistant responses and presents an interactive wizard for answering them.
- [**handoff**](extensions/handoff.ts) — Starts a fresh linked session with the latest complete assistant response, or `/handoff generate` creates a compact handoff draft from active context.
- [**bundle-loader**](extensions/bundle-loader.ts) — `/bundle` lists read-only state; the user-only `/bundle name` command loads skills and tools. No model-callable loader tool is exposed. See the [bundle-loader reference](docs/bundle-loader.md).
- [**prevent-idle**](extensions/prevent-idle.ts) — On macOS, holds a `kIOPMAssertionTypePreventUserIdleSystemSleep` assertion through `osascript` while Pi is working, then releases it when the agent settles.
- [**interactive-shell**](extensions/interactive-shell.ts) — Runs every `!!command` with direct terminal access while Pi's TUI is suspended. Short commands wait for a key after exit. Commands that stay open, such as a pager, return to Pi at exit. Plain `!command` retains normal captured-output behavior.
- [**workspace**](extensions/workspace/README.md) — Binds Pi sessions to Git branch workspaces, with optional pull requests and managed worktrees. Includes the `piw` launcher.
- [**agent-tools**](extensions/agent-tools/README.md) — Provides `read`, `find`, `grep`, `bash`, `git`, `gh`, `ask_user`, and Codex-backed `web_search` for all models. It also corrects the built-in `write` UTF-8 byte count. Search and process tools expose recoverable artifacts for omitted output. See the [tool documentation](extensions/agent-tools/README.md) for limits and non-obvious behavior.
