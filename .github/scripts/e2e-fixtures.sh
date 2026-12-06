#!/usr/bin/env bash
# Generated rather than committed: 301 files would clutter the repository, and
# run.txt has to differ on every run so that each run writes a commit instead
# of finding the content already there.
set -euo pipefail

dir=.github/fixtures/generated
rm -rf "$dir"
mkdir -p "$dir/many"
for i in $(seq -w 1 301); do
  printf 'file %s\n' "$i" >"$dir/many/f$i.txt"
done
printf '\x89PNG\r\n\x1a\n\x00\xff\xfe\x00' >"$dir/binary.bin"
printf '%s-%s\n' "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" >"$dir/run.txt"
