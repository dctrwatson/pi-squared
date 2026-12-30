#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../../_shared/github.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../_shared/github.sh"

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
