#!/usr/bin/env bash
set -euo pipefail

# Do not hide a missing executable from pr_require_commands.
if command -v gh >/dev/null 2>&1; then
  gh() {
    local diagnostics status
    # Send stdout directly to the caller. Show stderr only on failure.
    diagnostics=$(command gh "$@" 2>&1 1>&3 3>&-) || {
      status=$?
      if [ -n "$diagnostics" ]; then printf '%s\n' "$diagnostics" >&2; fi
      return "$status"
    }
  } 3>&1
fi

pr_die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

pr_require_commands() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null 2>&1 || pr_die "Missing required command: $name"
  done
}

pr_require_gh_auth() {
  gh auth status >/dev/null 2>&1 || pr_die "gh is not authenticated. Run 'gh auth login' first"
}

pr_require_repo() {
  git rev-parse --show-toplevel >/dev/null 2>&1 || pr_die "Current directory is not a Git repository"
}

pr_require_clean_tree() {
  local status
  status=$(git status --porcelain)
  [ -z "$status" ] || pr_die "Working tree is dirty. Commit or stash changes before continuing"
}

pr_absolute_path() {
  local input="$1" directory
  directory=$(cd "$(dirname "$input")" && pwd)
  printf '%s/%s\n' "$directory" "$(basename "$input")"
}

pr_existing_path() {
  [ -e "$1" ] || pr_die "Path does not exist: $1"
  pr_absolute_path "$1"
}

pr_create_workdir() {
  local directory="$1" prefix="$2"
  if [ -z "$directory" ]; then
    mktemp -d "${TMPDIR:-/tmp}/$prefix-XXXXXX"
  else
    mkdir -p "$directory" && pr_absolute_path "$directory"
  fi
}

pr_json_value() {
  local file="$1" expression="$2"
  jq -er "$expression" "$file"
}

pr_remote_head() {
  local remote="$1" branch="$2"
  git ls-remote --heads "$remote" "refs/heads/$branch" | awk -v ref="refs/heads/$branch" '$2 == ref { print $1 }'
}

pr_commit_records() {
  # NUL separators keep multiline messages intact in one history scan.
  git log --reverse --no-show-signature -z --format='%H%x00%s%x00%b' "$1" --
}

pr_write_commit_json() {
  local range="$1" repo_url="$2" output="$3"
  pr_commit_records "$range" \
    | jq -Rs --arg repo_url "$repo_url" '
      split("\u0000") | [range(0; length - 1; 3) as $i |
        .[$i] as $sha | $sha[:7] as $short | "\($repo_url)/commit/\($sha)" as $url |
        {sha:$sha,short:$short,subject:.[$i+1],body:(.[$i+2] | sub("\n+$"; "")),
         url:$url,markdown:"[`\($short)`](\($url))"}
      ]' >"$output"
}
