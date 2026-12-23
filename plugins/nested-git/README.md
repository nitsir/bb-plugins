# bb-plugin-nested-git

Nested Git Repository Discovery for BB: recursively finds `.git` entries
inside a workspace, shows the status of every repository, groups diffs by
repository, and manages branches and commits per repository — always
executing git on the Host Daemon that owns the files.

## Surfaces

- **Thread tab "Nested Git"** (fixed, on threads with an environment):
  scans the thread's workspace root and lists each repository with branch,
  ahead/behind, staged/unstaged/untracked/conflicted counts, +/− totals,
  and HEAD.
- **New Thread panel action "Nested Git"**: on the New Thread screen,
  before sending, shows the same overview for the workspace the composer
  currently points at — a reused environment, an unmanaged folder picked
  on a host, or the project's source folder on the selected/default host.
  Selections that create a fresh worktree/personal workspace on submit
  have no path to scan yet; the panel explains that and links to the
  sidebar page.
- **Sidebar page "Nested Git"**: pick any environment, or any host daemon
  plus an absolute path on that host, then scan.
- **Per-repository panels**: grouped diff by file (BB's diff viewer,
  untracked files included), branch list with switch / create-and-switch,
  stage/unstage + commit, a fast-forward-only **Pull** button whose label shows the
  incoming commits (`Pull ↓3`) and which is disabled when there is nothing to pull or the
  branch diverged, and recent history. The overview fetches each worktree on
  open and checks again one minute after each check finishes while the overview
  is visible. **Pull all** runs a fast-forward-only pull in all accessible
  worktrees in the workspace, regardless of the visible filters or the
  ahead/behind counts.
- **`bb nested-git` CLI**: `repos`, `status`, `diff`, `branches`,
  `history`, `switch`, `branch create`, `stage`, `unstage`, `commit`, `fetch`, `pull`.
  Default target is the invoking thread's environment; `--environment
  <id>` or `--host <id> --root <path>` select another root.
- **Agent tools**: `nested_git_overview`, `nested_git_diff`,
  `nested_git_manage`, plus the bundled `nested-git` skill.

## Architecture

- `contract.ts` — zod contracts shared by server, host worker, and UI
  types: the host RPC (`bb.host`) and the server→frontend RPC views.
- `host.ts` + `git-host-core.ts` — the `bb.host` entry. Runs on the Host
  Daemon next to the files: recursive `.git` discovery, porcelain-status
  parsing, per-file diff splitting, and mutations via `execFile("git")`
  (never a shell). Prunes heavy directories (`node_modules`, `.venv`, …),
  never follows symlinks, never descends into `.git` internals, and finds
  repositories nested inside other repositories (inner clones,
  submodules, worktrees via `.git` files; bare `*.git` directories are
  listed too).
- `server.ts` — resolves an environment (or explicit host + path) to
  `hostId` + root, validates repository paths stay under the root,
  calls the host worker, and exposes RPC + CLI + agent tools. The server
  never reads workspace paths from its own filesystem.
- `app.tsx` — the thread tab, the New Thread panel action, and the sidebar page.

## Settings

- `maxDepth` (default 5) — how deep below the root to look for `.git`.
- `maxRepositories` (default 100) — discovery stops here and flags the
  result truncated.
- `excludeDirs` — comma/newline-separated directory basenames never
  descended into.

## Develop

```
npm install
bb plugin build        # dist/server.js, dist/app.js, dist/host.js
bb plugin install .    # registers this directory in place
bb plugin dev          # rebuild + reload on every save
npm test               # vitest: discovery/status/diff/branch/commit + RPC + UI
```

Try it against a monorepo-shaped directory (a root repo with inner
clones): open a thread in that environment and use the **Nested Git**
tab, or run `bb nested-git repos`.

Requirements: `git` on PATH on the target host; the host daemon must be
connected for remote workspaces.
