---
name: delegate-implementation
description: Use when you delegate implementation to subagents or manage their PR follow-up.
---

# Delegate implementation

- Use one task-lifetime implementation subagent for each task that fits in one context. Keep independent reviewers separate.
- Keep the implementer until every PR for that task is merged. Validation, review, PR creation, and approval are not merge events. Leave the implementer idle between rounds. Idle subagents do not use the four concurrent work slots.
- Decide which findings to accept. Return accepted findings from independent reviews and PR reviews to the same implementer for fixes and validation.
- Stop before merge only if the user ends the task, approves a replacement, or accepts a final outcome without merge for all remaining PRs.
- Summarize each feedback round once in the task or handoff. Include dispositions, fixes, validation, open items, and changes to the assignment or the implementer's lifetime.
