# Draft or post review feedback

## Select the action

Use the user's latest instructions for each PR. A draft stays in the conversation. For an explicit request to post,
use only the requested action:

| Request | GitHub review event |
|---|---|
| Post feedback, leave comments, or submit a “no change” review | `COMMENT` |
| Respond to a question or comment | None. Reply in the original discussion. |
| Approve, with or without comments | `APPROVE` |
| Request changes | `REQUEST_CHANGES` |
| Withhold approval or skip | None. Comment only if separately requested. |

Do not infer a vote from the severity of a finding. Do not substitute approval for dismissal of a prior review.
Replies, thread resolution, CI triggers, and merges need separate authorization.

## Write the feedback

Load `writing-style` if available. Apply the user's selections, exclusions, and tone. Keep requested non-blocking
comments with an approval. Do not include private session notes or restricted information.

By default, sign each review once, not each inline comment. Sign each standalone reply separately. Put the
signature in italics on the last line of the body. Leave a blank line before it.

Choose the signature for each review pass or reply. Check it again before posting. Permission to post alone
does not imply supervision or direction.

| Signature | When to use it |
|---|---|
| `*— Automated agent review*` | No human checked this review pass. |
| `*— Supervised agent review*` | The user checked the overall findings and direction of this pass. |
| `*— Automated agent reply*` | The agent answered the thread without user direction on what to say. |
| `*— Directed agent reply*` | The user shaped the answer or stance. |

Prefer one inline comment per issue. Describe the condition and its effect. Ask a question when the intent is unclear.
Suggest a fix only when the evidence supports it. Put cross-file concerns and findings without a valid diff line in
the review body. For a draft, show the proposed action, body, and comment locations. Stop before submission.

## Submit and verify

1. Check for duplicate feedback. Leave pending reviews intact. Immediately before submission, confirm the repository,
   PR number, open state, draft status, base, and exact head SHA used for the review or reply. If the target or
   revision changed, stop. Reassess the change and get fresh authorization.
2. For a reply, confirm the target comment and post the reply in that discussion. Do not submit a review for a reply.
3. For a review, use `gh api` and `POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews` once per PR.
   Set `commit_id` to the full reviewed head SHA. Supply the explicit `event`, `body`, and any `comments`.
   Verify each comment's `path`, file `line`, and `side` against the diff. Use `LEFT` for deletions and `RIGHT`
   for additions or context.
4. Verify the reply or the review state, commit, and comments on GitHub. If the result is uncertain, check what GitHub
   recorded before retrying. Never repeat a successful submission. Return links to what you posted. Identify any
   omissions or changes to the head during submission.
