#!/usr/bin/env bash
set -Eeuo pipefail

INTERVAL="${PICODE_SYNC_INTERVAL:-15}"
if ! [[ "$INTERVAL" =~ ^[1-9][0-9]*$ ]]; then
  printf 'PICODE_SYNC_INTERVAL must be a positive integer (seconds).\n' >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR/.." rev-parse --show-toplevel)"
cd "$REPO_ROOT"

UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)"
if [[ -z "$UPSTREAM" ]]; then
  printf 'No upstream branch is configured for the current branch.\n' >&2
  exit 1
fi

last_notice=""
notice() {
  local message="$1"
  if [[ "$message" != "$last_notice" ]]; then
    printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$message"
    last_notice="$message"
  fi
}

printf 'Watching %s every %s seconds. Press Ctrl+C to stop.\n' "$UPSTREAM" "$INTERVAL"

while true; do
  if ! git fetch --quiet --prune; then
    notice "Git fetch failed; will retry."
    sleep "$INTERVAL"
    continue
  fi

  LOCAL_SHA="$(git rev-parse HEAD)"
  REMOTE_SHA="$(git rev-parse "$UPSTREAM" 2>/dev/null || true)"

  if [[ -z "$REMOTE_SHA" || "$LOCAL_SHA" == "$REMOTE_SHA" ]]; then
    last_notice=""
  elif git merge-base --is-ancestor HEAD "$UPSTREAM"; then
    if [[ -n "$(git status --porcelain)" ]]; then
      notice "Update available, but the working tree is not clean. Local changes were left untouched."
    elif git merge --quiet --ff-only "$UPSTREAM"; then
      printf '[%s] Updated to %s. Bun --watch should restart PiCode when source files change.\n' \
        "$(date '+%Y-%m-%d %H:%M:%S')" "$(git rev-parse --short HEAD)"
      last_notice=""
    else
      notice "Fast-forward update failed; local files were left untouched."
    fi
  elif git merge-base --is-ancestor "$UPSTREAM" HEAD; then
    # The local branch is ahead of the remote; never discard local commits.
    last_notice=""
  else
    notice "Local and remote branches have diverged. No automatic merge or reset was attempted."
  fi

  sleep "$INTERVAL"
done
