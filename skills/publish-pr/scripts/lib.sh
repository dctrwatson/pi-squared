#!/usr/bin/env bash
set -euo pipefail

pr_die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

pr_require_command() {
  command -v "$1" >/dev/null 2>&1 || pr_die "Missing required command: $1"
}

pr_absolute_path() {
  local input="$1"
  local directory
  directory=$(cd "$(dirname "$input")" && pwd)
  printf '%s/%s\n' "$directory" "$(basename "$input")"
}

pr_remote_head() {
  local remote="$1"
  local branch="$2"
  git ls-remote --heads "$remote" "refs/heads/$branch" | awk -v ref="refs/heads/$branch" '$2 == ref { print $1 }'
}

pr_canonical_existing_path() {
  local input="$1"
  [ -e "$input" ] || pr_die "Path does not exist: $input"
  pr_absolute_path "$input"
}

pr_require_repo() {
  git rev-parse --show-toplevel >/dev/null 2>&1 || pr_die "Current directory is not a Git repository"
}

pr_require_clean_tree() {
  local status
  status=$(git status --porcelain)
  [ -z "$status" ] || pr_die "Working tree is dirty. Commit or stash changes before continuing"
}

pr_json_value() {
  local file="$1"
  local expression="$2"
  jq -er "$expression" "$file"
}

pr_write_commit_json() {
  local range="$1"
  local repo_url="$2"
  local output="$3"
  # NUL separators keep multiline messages intact in one history scan.
  git log --reverse --no-show-signature -z --format='%H%x00%s%x00%b' "$range" -- |
    jq -Rs --arg repo_url "$repo_url" '
      split("\u0000") | [range(0; length - 1; 3) as $i |
        .[$i] as $sha | $sha[:7] as $short | "\($repo_url)/commit/\($sha)" as $url |
        {sha:$sha,short:$short,subject:.[$i+1],body:(.[$i+2] | sub("\n+$"; "")),
         url:$url,markdown:"[`\($short)`](\($url))"}
      ]' > "$output"
}

pr_validate_title_file() {
  local file="$1"
  [ -r "$file" ] || pr_die "Title file is not readable: $file"
  local title extra
  IFS= read -r title < "$file" || true
  title=${title%$'\r'}
  [ -n "$title" ] || pr_die "Title file is empty"
  extra=$(tail -n +2 "$file" | tr -d '\r\n')
  [ -z "$extra" ] || pr_die "Title file must contain exactly one line"
  printf '%s\n' "$title"
}
