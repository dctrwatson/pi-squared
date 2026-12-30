#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

usage() {
  cat >&2 <<'EOF'
Usage: post-feedback-replies.sh --state file [--results path] [--dry-run] <replies>
  --expected-head sha --reply item-id body [--reply item-id body]...
  --manifest replies.json
Use - for one reply body from standard input.
EOF
}
state_file=""
manifest_file=""
results_file=""
dry_run=false
inline_head=""
reply_ids=()
reply_bodies=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --state)
      [ "$#" -ge 2 ] || { usage; exit 1; }
      state_file="$2"
      shift 2
      ;;
    --expected-head)
      [ "$#" -ge 2 ] || { usage; exit 1; }
      inline_head="$2"
      shift 2
      ;;
    --reply)
      [ "$#" -ge 3 ] || { usage; exit 1; }
      [[ -n "$2" && "$2" != *$'\n'* ]] || feedback_die "--reply requires an item ID"
      # A missing body must not consume --dry-run or another option.
      case "$3" in
        --dry-run|--expected-head|--reply|--state|--results|--manifest|--help|-h) feedback_die "Missing reply body before $3" ;;
      esac
      reply_ids+=("$2")
      reply_bodies+=("$3")
      shift 3
      ;;
    --manifest)
      [ "$#" -ge 2 ] || { usage; exit 1; }
      manifest_file="$2"
      shift 2
      ;;
    --results)
      [ "$#" -ge 2 ] && [[ "$2" != --* ]] || { usage; exit 1; }
      results_file="$2"
      shift 2
      ;;
    --dry-run)
      dry_run=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *) feedback_die "Unknown argument: $1" ;;
  esac
done
[ -n "$state_file" ] || { usage; exit 1; }
if [ -n "$manifest_file" ]; then
  [ -z "$inline_head" ] && [ "${#reply_ids[@]}" -eq 0 ] || feedback_die "Do not combine --manifest with inline replies"
  manifest_file=$(feedback_existing_path "$manifest_file")
else
  [ -n "$inline_head" ] && [ "${#reply_ids[@]}" -gt 0 ] || { usage; exit 1; }
fi
for command in gh jq mktemp; do feedback_require_command "$command"; done
gh auth status >/dev/null 2>&1 || feedback_die "gh is not authenticated. Run 'gh auth login' first"
state_file=$(feedback_existing_path "$state_file")
workdir=$(feedback_json_value "$state_file" '.workdir')
repo=$(feedback_json_value "$state_file" '.repo')
pr_number=$(feedback_json_value "$state_file" '.pr.number')
viewer=$(feedback_json_value "$state_file" '.viewer')
published_head=$(jq -er '.published_head // empty | select(type == "string" and length > 0)' "$state_file" 2>/dev/null || true)
if [ "$dry_run" = true ]; then
  expected_head=${published_head:-$(feedback_json_value "$state_file" '.remote_head_sha')}
else
  [ -n "$published_head" ] || feedback_die "Real reply posting requires published state. Use --dry-run with preparation state"
  expected_head=$published_head
fi
if [ -z "$manifest_file" ]; then
  [ "$inline_head" = "$expected_head" ] || feedback_die "--expected-head does not match the selected state head"
  # Save the exact batch for preview and retry. Use indexes, not GitHub IDs, as file names.
  directory=$(mktemp -d "$workdir/replies-XXXXXX")
  stdin_used=false
  for index in "${!reply_ids[@]}"; do
    body_path="$directory/$index.md"
    if [ "${reply_bodies[$index]}" = "-" ]; then
      [ "$stdin_used" = false ] || feedback_die "Only one reply can read standard input"
      stdin_used=true
      cat > "$body_path"
    else
      printf '%s' "${reply_bodies[$index]}" > "$body_path"
    fi
    grep -q '[^[:space:]]' "$body_path" || feedback_die "Empty reply for ${reply_ids[$index]}"
  done
  manifest_file="$directory/replies.json"
  printf '%s\n' "${reply_ids[@]}" | jq -Rn --arg head "$inline_head" '
    {version:1,expected_head:$head,replies:([inputs] | to_entries | map({item_id:.value,body_file:"\(.key).md"}))}' > "$manifest_file"
  printf 'MANIFEST=%s\n' "$manifest_file"
fi
[ "$(feedback_json_value "$manifest_file" '.version')" = "1" ] || feedback_die "Unsupported reply manifest version"
reply_count=$(jq '.replies | length' "$manifest_file")
unique_count=$(jq '[.replies[].item_id] | unique | length' "$manifest_file")
[ "$reply_count" -eq "$unique_count" ] || feedback_die "Reply manifest contains duplicate item IDs"
manifest_head=$(feedback_json_value "$manifest_file" '.expected_head')
[ "$manifest_head" = "$expected_head" ] || feedback_die "Reply manifest expected_head does not match the selected state head"
normalized=$(feedback_json_value "$state_file" '.artifacts.normalized')
[ -r "$normalized" ] || feedback_die "Normalized feedback is not readable: $normalized"
manifest_dir=$(dirname "$manifest_file")
if [ -z "$results_file" ]; then
  results_file="$workdir/reply-results.json"
  # A preview must not bind the real post receipts to a pre-publication head.
  if [ "$dry_run" = true ] && [ ! -e "$results_file" ]; then
    results_file="$workdir/preview-$expected_head.json"
  fi
fi
results_file=$(feedback_absolute_path "$results_file")

verify_head() {
  local current
  current=$(gh pr view "$pr_number" --repo "$repo" --json state,headRefOid,headRefName,url)
  [ "$(jq -r '.state' <<<"$current")" = "OPEN" ] || feedback_die "PR #$pr_number is not open"
  [ "$(jq -r '.headRefOid' <<<"$current")" = "$expected_head" ] || feedback_die "GitHub PR head changed. Prepare feedback again before previewing or posting replies"
}
verify_head

if [ -e "$results_file" ]; then
  [ "$(jq -r '.version' "$results_file")" = "1" ] || feedback_die "Unsupported reply results version"
  [ "$(jq -r '.repo' "$results_file")" = "$repo" ] || feedback_die "Reply results belong to a different repository"
  [ "$(jq -r '.pr_number' "$results_file")" = "$pr_number" ] || feedback_die "Reply results belong to a different PR"
  [ "$(jq -r '.expected_head' "$results_file")" = "$expected_head" ] || feedback_die "Reply results belong to a different PR head"
else
  mkdir -p "$(dirname "$results_file")"
  jq -n --arg repo "$repo" --argjson pr_number "$pr_number" --arg expected_head "$expected_head" \
    '{version:1,repo:$repo,pr_number:$pr_number,expected_head:$expected_head,posted:[]}' > "$results_file"
fi

item_data() {
  local item_id="$1"
  local kind=${item_id%%:*}
  local value=${item_id#*:}
  case "$kind" in
    thread) jq -c --arg value "$value" 'first(.review_threads[]? | select(.thread_id == $value)) // empty' "$normalized" ;;
    issue-comment) jq -c --arg value "$value" 'first(.issue_comments[]? | select((.id | tostring) == $value)) // empty' "$normalized" ;;
    review) jq -c --arg value "$value" 'first(.reviews[]? | select((.id | tostring) == $value)) // empty' "$normalized" ;;
    *) feedback_die "Unsupported feedback item ID: $item_id" ;;
  esac
}

# Check every target and stage every body before the first POST.
queue=$(mktemp -d)
trap 'rm -rf "$queue"' EXIT
pending_ids=()
endpoints=()
for ((index = 0; index < reply_count; index++)); do
  entry=$(jq -c --argjson index "$index" '.replies[$index]' "$manifest_file")
  item_id=$(jq -er '.item_id' <<<"$entry")
  body_path=$(jq -er '.body_file' <<<"$entry")
  if [[ "$body_path" != /* ]]; then body_path="$manifest_dir/$body_path"; fi
  [ -f "$body_path" ] && [ -r "$body_path" ] || feedback_die "Reply body is not readable: $body_path"
  data=$(item_data "$item_id")
  [ -n "$data" ] || feedback_die "Feedback item was not found: $item_id"
  if jq -e --arg id "$item_id" '.posted[]? | select(.item_id == $id)' "$results_file" >/dev/null; then
    printf 'SKIP_POSTED=%s\n' "$item_id"
    continue
  fi
  kind=${item_id%%:*}
  if [ "$kind" != "thread" ] && jq -e --arg id "$item_id" '.handled_item_ids | index($id)' "$normalized" >/dev/null; then
    printf 'SKIP_HANDLED=%s\n' "$item_id"
    continue
  fi
  if [ "$kind" = "thread" ] && [ "$(jq -r '.latest_author // empty' <<<"$data")" = "$viewer" ]; then
    printf 'SKIP_AWAITING_REVIEWER=%s\n' "$item_id"
    continue
  fi

  send_body="$queue/${#pending_ids[@]}"
  cat "$body_path" > "$send_body"
  endpoint=""
  case "$kind" in
    thread)
      root_comment=$(jq -er '.root_comment_id' <<<"$data")
      endpoint="repos/$repo/pulls/$pr_number/comments/$root_comment/replies"
      ;;
    issue-comment|review)
      marker="<!-- pi-feedback:handled $item_id -->"
      if ! grep -Fq "$marker" "$send_body"; then
        [ ! -s "$send_body" ] || printf '\n' >> "$send_body"
        printf '%s\n' "$marker" >> "$send_body"
      fi
      endpoint="repos/$repo/issues/$pr_number/comments"
      ;;
  esac
  pending_ids+=("$item_id")
  endpoints+=("$endpoint")
done

for index in "${!pending_ids[@]}"; do
  item_id=${pending_ids[$index]}
  kind=${item_id%%:*}
  endpoint=${endpoints[$index]}
  send_body="$queue/$index"
  if [ "$dry_run" = true ]; then
    printf 'DRY_RUN_ITEM=%s\n' "$item_id"
    printf 'ENDPOINT=%s\n' "$endpoint"
    printf '%s\n' "--- BODY $item_id ---"
    cat "$send_body"
    printf '%s\n' "--- END BODY $item_id ---"
    continue
  fi

  verify_head
  response=$(jq -Rs '{body:.}' < "$send_body" | gh api -X POST "$endpoint" --input -)
  url=$(jq -r '.html_url // .url // empty' <<<"$response")
  temporary=$(mktemp "$results_file.XXXXXX")
  jq --arg item_id "$item_id" --arg kind "$kind" --arg url "$url" \
    '.posted += [{item_id:$item_id,kind:$kind,url:(if $url == "" then null else $url end)}]' \
    "$results_file" > "$temporary"
  mv "$temporary" "$results_file"
  printf 'POSTED=%s\n' "$item_id"
  if [ -n "$url" ]; then printf 'URL=%s\n' "$url"; fi
done
printf 'RESULTS=%s\n' "$results_file"
