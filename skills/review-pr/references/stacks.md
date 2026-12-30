# Review a PR stack

Trace dependencies from the supplied PR. Confirm each PR's actual base and head. Do not infer membership from
PR numbers or a common author. Distinguish stack members from related PRs that only supply context.

Review in dependency order. Check each PR's own diff, then check how the changes work together. Report a defect on
the PR that introduces it. Identify dependent PRs that cannot merge safely without the fix. Do not assume a proposed
follow-up will land first.

Use a compact table with one row per PR: link, reviewed head, recommendation, and outstanding concerns or merge
conditions. Qualify finding numbers with the PR number. For a large stack, keep detailed notes in a private temporary
file outside the checkout. Give the user its path.

On re-review, refresh all relevant heads and bases. Recheck affected dependents even if their heads did not change.
Preserve the user's decisions for each PR. Submit reviews only for the selected PRs. Honor exclusions and restrictions
such as ready-for-review only. Report successes and outstanding actions separately.
