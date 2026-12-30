# PR text

Use `writing-style` when available. Read the current PR text before you change it. Preserve unrequested fields, required template headings, and checkboxes.

Use the request, session context, and verified issue or PR references to explain the motivation and outcome. Do not only list changes from the diff. If a reference covers more work than this PR, explain which part this PR addresses. Mention follow-up work only to clarify the scope.

Use short paragraphs. For a typical body, write 40 to 120 words and at least two substantive sentences. Do not count required template text. Add detail only for scope, risk, migration, or rollout. Do not add filler.

Omit routine check results and statements about validation that was not done, unless the user or template requires them. If required, use one short accurate line. Do not list commands, test tiers, or validation steps. Do not claim tests or work that did not occur.

Without a template, use:

```markdown
## Summary
<Motivation and outcome>

## Changes
<Logical changes for reviewers>

## Notes
<Migration or material risks>
```

Omit `## Notes` when there is no migration or material risk.

For each GitHub PR, issue, comment, review, or commit reference, use a Markdown link with a full `https://github.com/owner/repo/...` URL from the artifacts. Do not rely on bare `#123`, `owner/repo#123`, relative links, or unlinked commit SHAs. Use a closing keyword only when the user explicitly asks to close an issue.
