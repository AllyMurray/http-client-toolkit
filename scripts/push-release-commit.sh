#!/usr/bin/env bash
set -euo pipefail

# A push with GITHUB_TOKEN doesn't trigger push workflows. Dispatch the
# required CI explicitly on the exact commit we want to fast-forward to.
candidate="release-candidate/${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
git push origin "HEAD:refs/heads/$candidate"
trap 'git push origin --delete "$candidate" || echo "::warning::Could not remove $candidate"' EXIT

run_id=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/dispatches" \
  -H 'X-GitHub-Api-Version: 2026-03-10' -f ref="$candidate" --jq '.workflow_run_id')
[[ "$run_id" =~ ^[0-9]+$ ]]
gh run watch "$run_id" --exit-status --interval 10

# A concurrent update to main must stop the release before npm sees it.
git push origin HEAD:refs/heads/main
