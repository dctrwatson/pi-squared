# π²

Repository for [Pi](https://buildwithpi.ai/) skills, extensions, and system prompts.

Requires Pi 1.10.0 or newer and Node.js 22.19.0 or newer.

## Validation

Install [shfmt](https://github.com/mvdan/sh) and [ShellCheck](https://www.shellcheck.net/)
on your `PATH` for development. On macOS, run `brew install shfmt shellcheck`.

Run `npm run check` to apply safe Biome fixes, reject lint warnings and errors,
check TypeScript, and run `npm run check:shell`. Biome checks `extensions/**/*.ts`,
`skills/**/*.ts`, `tests/**/*.ts`, `biome.json`, `package.json`, and `tsconfig.json`.

Run `npm run check:shell` to check shell formatting with shfmt and lint with ShellCheck.
Run `npm run fmt:shell` to apply the formatting rules in `.editorconfig`.
Both commands include the Bash launchers in `bin/`.

Run `npm run test:quick` for extension tests except `workspace-*`. Run `npm test`
for all tests, or use `npm run test:extensions` or `npm run test:skills` for one suite.
For a single file, run `node --test tests/extensions/agent-tools-inputs.test.ts`.

The npm scripts run `.test.ts` and `.test.mjs` files in separate processes. They
ignore system and user Git configuration and share the Node.js compile cache.
To see the elapsed time for each file, run `TEST_TIMINGS=1 npm run test:quick`.
File times include startup and can overlap.

See the [production audit gate](docs/production-audit.md) and the
[model context map](docs/model-context.md). Profiles that must validate a role
before native input can use the [startup fence helper](docs/startup-fence.md).

## System prompts

- [**sre-writer**](system-prompts/sre-writer.md) — A distinguished SRE and technical document writer. Run `pi-sre-writer` from your document directory; it accepts Pi options and prompts.

## Skills

- [**delegate-implementation**](skills/delegate-implementation/SKILL.md) — Keeps implementation subagents available for fixes and validation through PR merge.
- [**drive-pi-via-rex**](skills/drive-pi-via-rex/SKILL.md) — Starts or attaches to an interactive Pi worker in Rex, sends prompts, and collects replies.
- [**publish-pr**](skills/publish-pr/SKILL.md) — Creates PRs, publishes branch changes, or edits requested PR text. Cleans local `pi:` checkpoints before a push; branch-only updates preserve PR text and metadata.
- [**pdc-incident-note**](skills/pdc-incident-note/SKILL.md) — Adds a note to a PagerDuty incident with `pdc`.
- [**review-pr**](skills/review-pr/SKILL.md) — Reviews GitHub PRs and stacks, checks fixes on re-review, and submits feedback only on explicit request.
- [**revise-pr**](skills/revise-pr/SKILL.md) — Handles GitHub PR feedback end-to-end: reviews comments and inline threads, makes or plans the appropriate changes, and posts replies on GitHub.

### Conditional skills

To add skills by GitHub repository, create `conditional-skills.json` in the Pi agent directory
(default: `~/.pi/agent/`). Use absolute paths or paths that start with `~/`.

```json
{
  "skills": ["~/private/skills/domain"],
  "excludeRepos": ["example/public-project", "user/personal-project"]
}
```

At startup and on `/reload`, [conditional-skills](extensions/conditional-skills.ts) checks the Git `origin`
of the session directory. It adds the skills for **all GitHub repositories except those listed**, including
new public repositories. Names are case-insensitive. The extension does not check visibility or contact GitHub.
If the configuration or GitHub origin is missing, the extension adds no skills.

Keep these skills out of other skill lists and discovery directories. Exclusions do not remove skills from
other sources or clear conversation history. Start a new session when you change repositories.

## Manual skills

These skills are not in the package skill list. Load them explicitly or attach them to a persona.

- [**go-code-review**](manual-skills/go-code-review/SKILL.md) — Adds Go-specific concurrency, domain-type, compatibility, and style guidance to the reviewer persona.

## Subagent personas

- [**worker**](extensions/subagents/personas/worker.md) — Executes bounded implementation and production tasks with explicit ownership.
- [**reviewer**](extensions/subagents/personas/reviewer.md) — Reviews implementation changes for correctness and regressions.
- [**explorer**](extensions/subagents/personas/explorer.md) — Finds and organizes relevant evidence with citations.
- [**analyst**](extensions/subagents/personas/analyst.md) — Gives independent diagnoses, compares options, and recommends actions with supporting evidence.
- [**test-analyst**](extensions/subagents/personas/test-analyst.md) — Analyzes behavior and test coverage, running focused tests when useful.
- [**doc-auditor**](extensions/subagents/personas/doc-auditor.md) — Audits repository and code documentation against the implementation.

## Extensions

Repository-defined Pi harness tools use `snake_case` inputs. Their result details include `ok` and `tool`. Recoverable failures also include `error.code` and `error.message`.

- [**subagents**](extensions/subagents/README.md) — Runs Pi-only asynchronous subagent sessions with separate conversation context, shared host authority, normal Pi tool access, bundled agent tools and sleep prevention, selectable lifetimes, explicit blocker handoffs, and human controls.
- [**prevent-idle**](extensions/prevent-idle.ts) — On macOS, uses `caffeinate -i -w <pid>` to prevent idle system sleep until the agent settles or Pi exits. The display can still sleep.
- [**interactive-shell**](extensions/interactive-shell.ts) — Runs every `!!command` with direct terminal access while Pi's TUI is suspended. Short commands wait for a key after exit. Commands that stay open, such as a pager, return to Pi at exit. Plain `!command` retains normal captured-output behavior.
- [**workspace**](extensions/workspace/README.md) — Binds Pi sessions to Git branch workspaces, with optional pull requests and managed worktrees. Includes the `piw` launcher.
- [**agent-tools**](extensions/agent-tools/README.md) — Provides `read`, `find`, `grep`, `bash`, `bash_job`, `git`, `gh`, `ask_user`, and Codex-backed `web_search`. Search and process tools save output omitted from the preview when capture succeeds. See the [tool documentation](extensions/agent-tools/README.md) for availability and limits.
