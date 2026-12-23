---
name: nested-git
description: Discover nested git repositories inside a workspace, read per-repository status and grouped diffs, and switch branches, stage, or commit in one repository at a time with the `bb nested-git` CLI or the nested_git_* agent tools. Use whenever a workspace may contain more than one git repository (monorepo roots, inner clones, submodules, fixtures) or the user asks about nested repos, per-repo status/diff/branch/commit.
---

# Nested Git

A workspace root can contain many git repositories: the root may itself be
a repo, and other repos can be nested below it (inner clones, submodules,
example projects). This plugin discovers them recursively and manages each
one independently. Git always runs on the Host Daemon that owns the files,
so a remote workspace is operated on its own machine.

## Commands

| Command | Effect |
| --- | --- |
| `bb nested-git repos` | List every discovered repository: relative path, branch, ahead/behind, staged/unstaged/untracked/conflicted counts, HEAD. Add `--dirty-only`, `--json`. |
| `bb nested-git status <repo>` | Detailed status for one repository, including the changed-file list. |
| `bb nested-git diff <repo> [--file <path>]` | Uncommitted diff of one repository, grouped by file (untracked files included). Text capped at 900000 characters; use `--file` for one file. |
| `bb nested-git branches <repo>` | Local branches (`*` = current) and remote branches of one repository. |
| `bb nested-git history <repo> [--limit N]` | Recent commits of one repository. |
| `bb nested-git switch <repo> <branch>` | Switch one repository to a branch (remote names like `origin/main` create a tracking branch). Fails safely on a dirty conflict. |
| `bb nested-git branch create <repo> <name> [--from <branch>]` | Create a branch in one repository and switch to it. |
| `bb nested-git stage <repo> <paths...>` | Stage repo-relative paths in one repository. |
| `bb nested-git unstage <repo> <paths...>` | Unstage paths (worktree contents kept). |
| `bb nested-git commit <repo> --message "<msg>" [--path a,b] [--stage-all]` | Commit in that one repository only. Default: already-staged files plus `--path` files. `--stage-all` runs `git add -A` in that repository first. |
| `bb nested-git fetch <repo>` | Fetch one repository's remotes (`git fetch --prune`). Moves the ahead/behind counts and reports incoming commits or a divergence; never touches files or local branches. Run it before saying a repository has no new remote commits. |
| `bb nested-git pull <repo>` | Fast-forward one repository from its upstream (`git pull --ff-only`, never a merge or rebase). A diverged branch, missing upstream, or detached HEAD fails and changes nothing. |

`<repo>` is a path relative to the workspace root (`.` for the root
repository) or an absolute path on the host inside the root.

Targets (pick one; default is the invoking thread's environment):

- `--environment <envId>`
- `--host <hostId> --root <absolute-path-on-that-host>`
- run inside a thread with no flags.

Add `--json` to any command when the output drives code.

## Agent tools

- `nested_git_overview` — same discovery + status as `repos`; returns exact
  `repoPath` values to use afterwards.
- `nested_git_diff` — grouped diff for one repository (optional single
  `filePath`).
- `nested_git_manage` — `switch`, `create_branch`, `stage`, `unstage`, or
  `commit`, `pull`, or `fetch` for one repository.

## Procedure

1. Run `bb nested-git repos` (or `nested_git_overview`) before touching
   any repository. Use the printed relative paths; never guess a nested
   repository path.
2. To inspect changes, run `bb nested-git diff <repo>` for the one repo the
   user asked about — do not dump every repo's diff at once.
3. Before switching branches, check `status`: a switch with conflicting
   uncommitted changes fails in git; report that instead of forcing it
   (the plugin never discards or stashes your changes behind your back).
4. To commit, stage deliberately (`stage` command or `--path` flags),
   confirm with `status`, then `commit` with a message the user asked for
   or approved. Only ever commit the repository named — never sweep every
   dirty repo into a commit.
5. Re-run `repos` after branch/commit operations and summarize per
   repository what changed.

## Rules

- Discovery is bounded by the plugin settings (max depth, max repositories,
  excluded directory names such as `node_modules`). If a repository is
  missing, mention the truncation note in `repos` output rather than
  concluding it does not exist.
- A repository showing `inaccessible` usually means the Host Daemon is
  offline or git is not installed on that host; surface the message.
- Paths in `stage`/`unstage`/`--path`/`--file` are always repo-relative;
  the plugin refuses absolute paths and `..` escapes.
- Bare repositories are listed but have no worktree status, branches to
  switch, or commits to make.
- Ahead/behind counts compare with the last fetch, not with the live remote.
  Run `fetch` before concluding that nothing is incoming.
- `pull` is fast-forward only. When git refuses (diverged branch, no upstream,
  detached HEAD), report git's message; never retry with a merge or rebase on
  the user's behalf.
