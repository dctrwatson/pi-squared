#!/usr/bin/env bash
# Check or format shell scripts, including the launchers without file extensions.
set -euo pipefail

main() {
  local -a roots=(bin extensions manual-skills scripts skills tests)
  case "${1:-}" in
    check)
      shfmt -d "${roots[@]}"
      # Keep spaces in file names without mapfile, which macOS Bash lacks.
      local paths path
      local -a files=()
      paths=$(shfmt -f "${roots[@]}")
      while IFS= read -r path; do
        files+=("${path}")
      done <<<"${paths}"
      shellcheck "${files[@]}"
      ;;
    fmt) shfmt -w "${roots[@]}" ;;
    *)
      echo 'Usage: shell.sh check|fmt' >&2
      exit 2
      ;;
  esac
}

main "$@"
