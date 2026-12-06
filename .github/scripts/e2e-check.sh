#!/usr/bin/env bash
# Checks what the E2E sync wrote to the sandbox repositories.
# Needs GH_TOKEN, SYNCED_FILES and PULL_REQUEST_URLS (the action's outputs).
set -euo pipefail

branch=files-sync/wadackel-files-sync-action-0
failed=0

check() {
  local what=$1
  shift
  if "$@"; then
    echo "ok: $what"
  else
    echo "::error::E2E check failed: $what"
    failed=1
  fi
}

synced() {
  jq -e --arg f "$1" 'index($f) != null' <<<"$SYNCED_FILES" >/dev/null
}

synced_count() {
  jq -e --arg p "$1" --argjson n "$2" '[.[] | select(startswith($p))] | length == $n' <<<"$SYNCED_FILES" >/dev/null
}

same_blob() {
  local repo=$1 path=$2 local_path=$3
  local remote
  remote=$(gh api "repos/$repo/contents/$path?ref=$branch" -q .sha)
  [ "$remote" = "$(git hash-object "$local_path")" ]
}

check "3 pull requests in the outputs" jq -e 'length == 3' <<<"$PULL_REQUEST_URLS"
check "all 301 files beyond the compare limit of 300 are in synced_files" \
  synced_count files/generated/many/ 301
check "the deleted file that compare pairs with an add as a rename is in synced_files" synced e2e/seed.txt
check "the added file of that pair is in synced_files" synced e2e/moved.txt
for repo in wadackel/files-sync-action-sandbox1 wadackel/files-sync-action-sandbox2; do
  check "$repo: the file that is not valid UTF-8 arrived byte for byte" \
    same_blob "$repo" files/generated/binary.bin .github/fixtures/generated/binary.bin
  check "$repo: this run's commit is on the pull request branch" \
    same_blob "$repo" files/generated/run.txt .github/fixtures/generated/run.txt
done

exit "$failed"
