---
description: Delete local and remote branches whose changes are merged into main
---

Review all local and remote branches in this repository and delete branches
confirmed merged into `main`. Carry out the cleanup; invoking this command
authorizes the deletions described below.

1. Read the repository instructions. Inspect `git status --short`,
   `git remote -v`, and `git worktree list --porcelain`. Fetch every remote with
   pruning before deciding what to delete. Stop if fetching fails.
2. Identify the authoritative remote `main` for this repository (normally
   `origin/main`). Use its freshly fetched commit as the merge target, even if
   local `main` is behind. Do not move local `main` or change working files.
   If the authoritative remote is ambiguous, ask the user to identify it.
3. Inventory every local branch and every remote's actual branch refs. Preserve
   `main`, remote default branches, symbolic refs such as `origin/HEAD`, and all
   branches checked out in any worktree, including this one. Do not switch or
   detach worktrees to make their branches deletable.
4. A branch is eligible when its exact tip is an ancestor of the authoritative
   `main`, as verified by `git merge-base --is-ancestor`.
5. Also check squash and rebase merges. For GitHub, use `gh` to paginate through
   merged pull requests, including their base branch, merge commit, head branch,
   and head commit. A PR is evidence only when its base is `main`, its merge
   commit is reachable from the target, and the branch's current tip exactly
   matches the merged PR head commit. Never delete based on a branch name alone:
   a branch may have received new commits since its PR merged. For other hosts,
   use equivalent available PR metadata. If metadata cannot be read, continue
   with Git evidence and report the limitation.
6. For remaining branches, `git cherry <target> <branch>` can establish patch
   equivalence for non-merge commits: delete only if every unique commit is
   accounted for and patch-equivalent. A branch with unique merge commits needs
   separate evidence; `git cherry` alone is insufficient. Keep branches with
   any unverified changes. Do not infer that a change is merged merely because
   a similar feature exists on `main`.
7. Record candidate refs, their exact commit IDs, and the evidence for deletion.
   Briefly report the findings, then delete eligible branches without another
   confirmation. Skip candidates whose refs changed during the review.
   For remote deletion, use an explicit lease for each recorded branch tip:
   `git push --force-with-lease=refs/heads/<branch>:<recorded-oid> <remote> :refs/heads/<branch>`.
   Do not bypass repository push hooks. For local deletion, recheck worktree
   occupancy and use `git update-ref -d refs/heads/<branch> <recorded-oid>` so
   deletion fails if the tip has changed. Never use an unconditional force
   deletion. Handle failures per branch and report them accurately.
8. Fetch and prune again, list remaining local and remote branches, and verify
   remote deletions against the remote's actual refs. Review newly discovered
   branches before considering them for deletion. Confirm working files remain
   unchanged. Report local and remote deletion counts, retained branches and
   reasons, and any failures or incomplete verification.
