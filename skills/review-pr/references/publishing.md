# Draft or post review feedback

## Select the action

Use the user's latest instructions for each PR. A draft stays in the conversation. For an explicit request to post,
use only the requested action:

| Request | GitHub review event |
|---|---|
| Post feedback or leave comments with no change to the vote | `COMMENT` |
| Respond to a question or comment | None. Reply in the original discussion. |
| Approve, with or without comments | `APPROVE` |
| Request changes | `REQUEST_CHANGES` |
| No change, withhold approval, or skip | None. Comment only if separately requested. |

Do not infer a vote from the severity of a finding. Do not substitute approval for dismissal of a prior review.
Replies, thread resolution, CI triggers, and merges need separate authorization.

## Write the feedback

Load `writing-style` if available. Apply the user's selections, exclusions, and tone. Keep requested non-blocking
comments with an approval. Do not include private session notes or restricted information.

By default, put a short signature in italics on the last line of the review or standalone reply body. Leave a blank
line before it. Match the signature to the agent's contribution, for example, `*— Reviewed by an agent*` or
`*— Response by an agent*`. Sign the review once, not each inline comment.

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
