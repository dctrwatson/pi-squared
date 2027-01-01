Pi extensions and skills repo. No build step. Run `npm run check` to apply safe Biome fixes, verify TypeScript, and check shell scripts. Run `npm run test:quick` by default. For `extensions/workspace` changes, run the affected workspace test because `test:quick` excludes workspace tests. Run `npm test` only when full-suite coverage is necessary.

Use ASD-STE100 style for all technical prose, including documentation and code comments; preserve code, identifiers, literals, quotations, and fixed API/UI terms.

When implementing skills and extensions, treat context efficiency as a primary design constraint without sacrificing effectiveness. Keep always-loaded metadata, prompts, and tool output concise; use progressive disclosure and on-demand reads for detail; and avoid injecting redundant, low-value, or readily discoverable information into model context.

Keep `docs/` for maintained reference documentation. When a task is complete, put lasting contracts and decisions in the relevant code, tests, reference documentation, or commit history, then remove the task plans, progress notes, and reports.

Support only MacOS and Linux.

Do not use the `.pi` directory in this repo.

## Tests

- Test behavior and stable contracts, not incidental prose in skills, prompts, tool
  descriptions, or UI text. Each exact-text assertion must protect a documented
  contract, such as protocol literals or byte-for-byte content delivery. Make that
  contract clear in the test. Do not replace wording checks with looser regular expressions.
- Check resource metadata, references, loading, and executable examples. Test safety
  through enforced behavior, not the presence of warning text. Text assertions and
  scripted model responses do not prove that a model follows instructions.

## Bash

Follow the [Google Shell Style Guide](https://google.github.io/styleguide/shellguide.html)
for new and changed Bash code. Use `#!/usr/bin/env bash` and `set -euo pipefail`.
Use the formatting rules in `.editorconfig`. Run `npm run fmt:shell` to apply them.
Run `npm run check:shell` to check formatting with shfmt and lint with ShellCheck.

## TypeScript and code quality

Use the [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html)
as the baseline for new and changed TypeScript, with selected
[upstream Pi code-quality rules](https://github.com/earendil-works/pi/blob/main/AGENTS.md#code-quality)
and repo choices below. Read source guidance only when needed. The rules below and
required API contracts take precedence:

- Read files in full before edits or audits. Do not use search snippets as a
  substitute for reading the affected files.
- Use two-space indentation, double-quoted strings, and semicolons. Target 120
  columns; do not split URLs or literals only to meet that target. Do not reformat
  unrelated code or add formatting tools as part of a behavior change. Biome uses
  these formatting rules for `extensions/**/*.ts`, `skills/**/*.ts`, and `tests/**/*.ts`. It also
  checks `biome.json`, `package.json`, and `tsconfig.json`.
- Keep Node.js ESM and explicit `.ts` extensions for relative imports. Use top-level
  imports and `import type` for type-only imports, not inline import types. Keep
  deliberate on-demand loading where needed for startup cost or mode isolation.
- Follow `tsconfig.json`. Use only erasable TypeScript syntax for Node.js strip-only
  mode: no parameter properties, enums, TypeScript namespaces, `import =`, or
  `export =`. Declare constructor fields explicitly and assign them in the
  constructor instead of using parameter properties.
- Use named exports, except where an entry point requires a default export, such as
  a Pi extension.
- Prefer `const`; use `let` only for reassignment. Do not use `var`. Use descriptive
  names, `UpperCamelCase` for types, and `lowerCamelCase` for variables and functions.
- Prefer `unknown` to `any` for unknown values. Use `any` only when necessary and
  explain why. Narrow types with runtime checks.
  Avoid type and non-null assertions; explain why a necessary assertion is safe
  when the reason is not clear from the code.
- Use interfaces for object shapes and type aliases for unions and other type
  expressions. Let TypeScript infer obvious types; add annotations when they make
  an API or a complex expression clearer.
- Check installed dependency types before using external APIs; do not guess. Do not
  remove functionality or weaken type safety to hide dependency type errors.
  Update an outdated dependency when needed to fix its type errors.
- Ask before removing functionality or code that appears intentional. Do not add
  backward compatibility unless the user asks for it.
- Inline single-line helpers that have only one call site.
- Write comments that explain intent and constraints, not comments that repeat
  the code or its types. Keep non-code text in ASD-STE100 style.
