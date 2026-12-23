Find every git repository nested inside a workspace, see each one's status
and grouped diff at a glance, and switch branches or commit in one
repository at a time — without touching its neighbours.

## What you get

- A **Nested Git** tab on every thread, scoped to the thread's workspace;
  a pre-flight panel on the New Thread screen that checks the workspace
  you are about to start in; plus a sidebar page that can scan any
  environment or any host + path.
- Recursive `.git` discovery per workspace root (depth, repository count,
  and excluded-directory limits are plugin settings).
- Per-repository status: branch, upstream ahead/behind, staged / unstaged /
  untracked / conflicted counts, +/- totals, and the HEAD commit.
- Grouped uncommitted diffs per repository and per file, including
  untracked files, rendered with BB's diff viewer.
- Independent branch management (switch, create-and-switch, remote
  tracking) and commits (stage/unstage selected files, then commit) for
  each repository separately.
- Automatic fetch for repository worktrees while the overview is open and a
  fast-forward-only pull from each repository's own upstream (`git pull --ff-only`). The pull button shows how many
  commits are incoming and stays off when there are none or the branch diverged; a
  diverged branch is refused, never merged or rebased.
- A `bb nested-git` CLI and `nested_git_*` agent tools with the same
  operations.

## How it works

The plugin server resolves the target environment to its host and root
path, then delegates to a host entry that runs on that machine's Host
Daemon — discovery, `git status`, diffs, and mutations all execute where
the files live, never on the BB server. Nothing leaves the machines
involved, and no account or API key is needed; `git` must be on PATH on
the target host.

## For agents

The bundled skill tells an agent to run `bb nested-git repos` first to
learn exact repository paths, diff or commit only the repository the user
named, and never force a branch switch over conflicting changes.
