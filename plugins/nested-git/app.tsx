// bb-plugin-nested-git — frontend entry.
//
// Surfaces:
// - a fixed "Nested Git" tab on every thread that has an environment,
//   scoped to that thread's workspace root;
// - a panel action on the New Thread screen: a pre-flight check of the
//   workspace the composer currently points at, before a task starts;
// - a sidebar page where any environment — or any host + absolute path —
//   can be the discovery root.
//
// All git data comes from the server RPC contract, which runs git on the
// Host Daemon that owns the files. Mutations publish a realtime signal so
// every mounted surface refetches at once.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  experimental_Diff as Diff,
  experimental_FileLink as FileLink,
  experimental_usePanelTabs as usePanelTabs,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
  useSdk,
  type ExperimentalThreadTabProps,
  type PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import type {
  NestedGitTarget,
  OperationOutput,
  OverviewOutput,
  OverviewRepo,
  RepoStatus,
} from "./contract";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type PanelKind = "diff" | "branches" | "commit" | "history";

const CHANGED_CHANNEL = "nested-git-changed";
const REMOTE_REFRESH_INTERVAL_MS = 60_000;
const REMOTE_REFRESH_CONCURRENCY = 4;

// ---------------------------------------------------------------------------
// Small building blocks
// ---------------------------------------------------------------------------

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function Badge({
  children,
  tone = "neutral",
  title,
}: {
  children: ReactNode;
  tone?: "neutral" | "good" | "warn" | "bad" | "info";
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border border-border px-1.5 py-px text-[11px] leading-4",
        tone === "neutral" && "bg-muted text-muted-foreground",
        tone === "good" && "border-emerald-600/40 bg-emerald-600/10 text-emerald-700 dark:text-emerald-300",
        tone === "warn" && "border-amber-600/40 bg-amber-600/10 text-amber-700 dark:text-amber-300",
        tone === "bad" && "border-destructive/40 bg-destructive/10 text-destructive",
        tone === "info" && "border-sky-600/40 bg-sky-600/10 text-sky-700 dark:text-sky-300",
      )}
    >
      {children}
    </span>
  );
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function runConfirmed(
  action: () => Promise<OperationOutput>,
  onOk: () => void,
): Promise<boolean> {
  try {
    const result = await action();
    if (result.ok) {
      toast.success(result.message);
      onOk();
      return true;
    }
    toast.error(result.message);
    return false;
  } catch (cause) {
    toast.error(errorText(cause));
    return false;
  }
}

function displayRepoName(repo: OverviewRepo, rootPath: string): string {
  if (repo.relativePath !== ".") return repo.relativePath;
  const parts = rootPath.split(/[\\/]+/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? rootPath;
}

// ---------------------------------------------------------------------------
// Per-repository panels
// ---------------------------------------------------------------------------

function DiffPanel({
  rpc,
  target,
  repo,
  environmentId,
}: {
  rpc: Rpc;
  target: NestedGitTarget;
  repo: OverviewRepo;
  environmentId: string | null;
}) {
  const [files, setFiles] = useState<
    { path: string; status: string; patch: string; binary: boolean; truncated: boolean }[] | null
  >(null);
  const [totalFiles, setTotalFiles] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openPaths, setOpenPaths] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    rpc
      .call("repoDiff", { target, repoPath: repo.path, filePath: null })
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setError(result.message ?? "git diff failed");
          setFiles([]);
          return;
        }
        setFiles(result.files);
        setTotalFiles(result.totalFiles);
        setTruncated(result.truncated);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, target, repo.path]);

  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (files === null) return <p className="text-sm text-muted-foreground">Loading diff…</p>;
  if (files.length === 0) {
    return <p className="text-sm text-muted-foreground">No uncommitted changes{totalFiles > 0 ? ` (${totalFiles} changed file(s) could not be patched)` : ""}.</p>;
  }

  const toggle = (path: string) =>
    setOpenPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  return (
    <div className="space-y-2">
      {truncated ? (
        <p className="text-xs text-muted-foreground">
          Diff truncated to stay within size limits — expand individual files below for their patches.
        </p>
      ) : null}
      {files.map((file) => {
        const open = openPaths.has(file.path);
        const workspacePath =
          repo.relativePath === "." ? file.path : `${repo.relativePath.replaceAll("\\", "/")}/${file.path}`;
        return (
          <div key={file.path} className="rounded-md border border-border">
            <div className="flex items-center gap-2 px-3 py-1.5">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm"
                aria-expanded={open}
                onClick={() => toggle(file.path)}
              >
                <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono text-[13px]">{file.path}</span>
              </button>
              <Badge tone={file.status === "untracked" ? "info" : file.status === "deleted" ? "bad" : "neutral"}>
                {file.status}
              </Badge>
              {file.binary ? <Badge>binary</Badge> : null}
              {file.truncated ? <Badge tone="warn">truncated</Badge> : null}
              {environmentId ? (
                <FileLink
                  target={{ kind: "workspace", environmentId, path: workspacePath }}
                  className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
                >
                  Open file
                </FileLink>
              ) : null}
            </div>
            {open ? (
              <div className="border-t border-border">
                {file.patch.trim() === "" ? (
                  <p className="px-3 py-2 text-sm text-muted-foreground">
                    Patch too large to load here. Open the file to inspect it.
                  </p>
                ) : (
                  <Diff patch={file.patch} path={file.path} />
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

interface BranchRow {
  name: string;
  current: boolean;
  upstream: string | null;
  headSha: string | null;
}
interface RemoteBranchRow {
  name: string;
  switchTarget: string | null;
}

function BranchesPanel({
  rpc,
  target,
  repo,
  onChanged,
}: {
  rpc: Rpc;
  target: NestedGitTarget;
  repo: OverviewRepo;
  onChanged: () => void;
}) {
  const [local, setLocal] = useState<BranchRow[] | null>(null);
  const [remote, setRemote] = useState<RemoteBranchRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [fromBranch, setFromBranch] = useState("");

  useEffect(() => {
    let cancelled = false;
    rpc
      .call("repoBranches", { target, repoPath: repo.path, query: null, limit: 200 })
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setError(result.message ?? "git branch failed");
          setLocal([]);
          return;
        }
        setLocal(result.local);
        setRemote(result.remote);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, target, repo.path, nonce]);

  const act = async (key: string, action: () => Promise<OperationOutput>) => {
    setBusy(key);
    const ok = await runConfirmed(action, () => {
      onChanged();
      setNonce((value) => value + 1);
    });
    setBusy(null);
    return ok;
  };

  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (local === null) return <p className="text-sm text-muted-foreground">Loading branches…</p>;

  return (
    <div className="space-y-3">
      <div>
        <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Local branches</p>
        {local.length === 0 ? <p className="text-sm text-muted-foreground">No local branches yet.</p> : null}
        <ul className="divide-y divide-border">
          {local.map((branch) => (
            <li key={branch.name} className="flex items-center gap-2 py-1.5 text-sm">
              <Icon name={branch.current ? "Check" : "GitBranch"} className="size-4 shrink-0 text-muted-foreground" />
              <span className={cn("truncate font-mono text-[13px]", branch.current && "font-semibold")}>
                {branch.name}
              </span>
              {branch.current ? <Badge tone="good">current</Badge> : null}
              {branch.upstream ? <span className="truncate text-xs text-muted-foreground">→ {branch.upstream}</span> : null}
              <span className="flex-1" />
              {!branch.current ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void act(branch.name, () =>
                      rpc.call("switchBranch", {
                        target,
                        repoPath: repo.path,
                        branch: branch.name,
                        create: false,
                        fromBranch: null,
                      }),
                    )
                  }
                >
                  {busy === branch.name ? "Switching…" : "Switch"}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
      {remote.length > 0 ? (
        <div>
          <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Remote branches</p>
          <ul className="divide-y divide-border">
            {remote.map((branch) => (
              <li key={branch.name} className="flex items-center gap-2 py-1.5 text-sm">
                <span className="truncate font-mono text-[13px] text-muted-foreground">{branch.name}</span>
                <span className="flex-1" />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void act(branch.name, () =>
                      rpc.call("switchBranch", {
                        target,
                        repoPath: repo.path,
                        branch: branch.switchTarget ?? branch.name,
                        create: false,
                        fromBranch: null,
                      }),
                    )
                  }
                >
                  {busy === branch.name ? "Switching…" : "Switch"}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Input
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          placeholder="new-branch-name"
          aria-label="New branch name"
          className="w-52 font-mono text-[13px]"
        />
        <Input
          value={fromBranch}
          onChange={(event) => setFromBranch(event.target.value)}
          placeholder="From branch (optional, default HEAD)"
          aria-label="Base branch"
          className="w-56 font-mono text-[13px]"
        />
        <Button
          variant="secondary"
          size="sm"
          disabled={busy !== null || newName.trim() === ""}
          onClick={async () => {
            const name = newName.trim();
            const ok = await act(`create:${name}`, () =>
              rpc.call("switchBranch", {
                target,
                repoPath: repo.path,
                branch: name,
                create: true,
                fromBranch: fromBranch.trim() === "" ? null : fromBranch.trim(),
              }),
            );
            if (ok) {
              setNewName("");
              setFromBranch("");
            }
          }}
        >
          <Icon name="Plus" className="size-4" />
          Create &amp; switch
        </Button>
      </div>
    </div>
  );
}

function CommitPanel({
  rpc,
  target,
  repo,
  onChanged,
}: {
  rpc: Rpc;
  target: NestedGitTarget;
  repo: OverviewRepo;
  onChanged: () => void;
}) {
  const files = repo.status?.files ?? [];
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        files
          .filter((file) => file.kind === "tracked" && file.indexStatus !== null && file.indexStatus !== " ")
          .map((file) => file.path),
      ),
  );
  // Total from git status, not from the (capped) files list: with more
  // than 500 changed files the staged ones may all sit beyond the cap,
  // and the commit button must still be available.
  const stagedCount = repo.status?.staged ?? 0;
  const [message, setMessage] = useState("");
  const [stageAll, setStageAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const toggle = (path: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const stageSelected = async (staged: boolean) => {
    // Staging candidates: untracked files (no index entry yet) and tracked
    // files with worktree changes — including partially staged (MM)
    // files, whose unstaged hunks are exactly what Stage selected exists
    // to add explicitly. Keying off indexStatus alone would miss MM.
    const paths = files
      .filter((file) => selected.has(file.path))
      .filter((file) =>
        staged
          ? file.kind === "untracked" ||
            (file.kind === "tracked" &&
              file.worktreeStatus !== null &&
              file.worktreeStatus !== " ")
          : file.indexStatus !== null && file.indexStatus !== " ",
      )
      // A staged rename (indexStatus R) is one row (old → new) but two
      // index entries; unstaging only the new path would leave the
      // deletion of the old path staged, and the next index-only commit
      // would record just that deletion. Unstage both paths so the index
      // ends up empty. Copies (C) keep originalPath too, but their source
      // is a separate file with its own staged state — never touch it here.
      .flatMap((file) =>
        !staged && file.indexStatus === "R" && file.originalPath !== null
          ? [file.path, file.originalPath]
          : [file.path],
      );
    const uniquePaths = [...new Set(paths)];
    if (uniquePaths.length === 0) {
      setNotice(staged ? "Nothing selected needs staging." : "Nothing selected is staged.");
      return;
    }
    setBusy(staged ? "stage" : "unstage");
    const ok = await runConfirmed(
      () => rpc.call("stageFiles", { target, repoPath: repo.path, paths: uniquePaths, staged }),
      onChanged,
    );
    setBusy(null);
    if (!ok) setNotice(staged ? "Staging failed — see the error above." : "Unstaging failed — see the error above.");
  };

  // Commit writes exactly the current index. Worktree changes join the
  // commit only through an explicit action above (Stage selected / Stage
  // everything) — never implicitly via these checkboxes, because
  // re-adding a partially staged file (MM) would sweep its unstaged
  // hunks into the commit too.
  const commit = async () => {
    setBusy("commit");
    setNotice(null);
    const ok = await runConfirmed(
      () =>
        rpc.call("commitRepo", {
          target,
          repoPath: repo.path,
          message: message.trim(),
          stageAll,
          stagePaths: [],
        }),
      () => {
        setMessage("");
        onChanged();
      },
    );
    setBusy(null);
    if (!ok) setNotice("Commit failed — check the message, staged files, and git hooks on the host.");
  };

  if (files.length === 0) {
    return <p className="text-sm text-muted-foreground">No changes to stage or commit in this repository.</p>;
  }

  return (
    <div className="space-y-3">
      <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border">
        {files.map((file) => {
          const code =
            file.kind === "untracked"
              ? "??"
              : `${file.indexStatus ?? " "}${file.worktreeStatus ?? " "}`;
          return (
            <li key={file.path} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <Checkbox
                checked={selected.has(file.path)}
                onCheckedChange={() => toggle(file.path)}
                aria-label={`Select ${file.path}`}
              />
              <span className="font-mono text-xs text-muted-foreground">{code}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                {file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
              </span>
              {file.kind === "conflicted" ? <Badge tone="bad">conflicted</Badge> : null}
            </li>
          );
        })}
      </ul>
      {repo.status?.filesTruncated ? (
        <p className="text-xs text-muted-foreground">Showing the first {files.length} changed files.</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void stageSelected(true)}>
          {busy === "stage" ? "Staging…" : "Stage selected"}
        </Button>
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void stageSelected(false)}>
          {busy === "unstage" ? "Unstaging…" : "Unstage selected"}
        </Button>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <Checkbox checked={stageAll} onCheckedChange={(checked) => setStageAll(checked === true)} />
          Stage everything in this repository (<code>git add -A</code>) before committing
        </label>
      </div>
      <textarea
        value={message}
        onChange={(event) => setMessage(event.target.value)}
        placeholder={`Commit message for ${displayRepoName(repo, repo.path)}…`}
        aria-label="Commit message"
        rows={3}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
      />
      {notice ? (
        <p role="alert" className="text-sm text-destructive">
          {notice}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {stageAll
          ? "Everything in this repository will be staged, then committed."
          : stagedCount === 0
            ? "Nothing is staged yet — stage selected files (or enable “Stage everything”) first. Commit only writes what is already in the index."
            : `Commit writes exactly the ${stagedCount} staged file(s) in the index. Unstaged changes — including unstaged hunks of partially staged files — stay in the worktree; stage them explicitly first if they belong in this commit.`}
      </p>
      <Button
        size="sm"
        disabled={busy !== null || message.trim() === "" || (!stageAll && stagedCount === 0)}
        onClick={() => void commit()}
      >
        <Icon name="Check" className="size-4" />
        {busy === "commit" ? "Committing…" : "Commit in this repository"}
      </Button>
    </div>
  );
}

function HistoryPanel({
  rpc,
  target,
  repo,
}: {
  rpc: Rpc;
  target: NestedGitTarget;
  repo: OverviewRepo;
}) {
  const [commits, setCommits] = useState<
    { sha: string; subject: string; author: string; date: string | null }[] | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    rpc
      .call("repoHistory", { target, repoPath: repo.path, limit: 15 })
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setError(result.message ?? "git log failed");
          setCommits([]);
          return;
        }
        setCommits(result.commits);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, target, repo.path]);

  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (commits === null) return <p className="text-sm text-muted-foreground">Loading history…</p>;
  if (commits.length === 0) return <p className="text-sm text-muted-foreground">No commits yet on this branch.</p>;
  return (
    <ul className="divide-y divide-border">
      {commits.map((commit) => (
        <li key={commit.sha} className="flex items-baseline gap-2 py-1.5 text-sm">
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{commit.sha.slice(0, 8)}</span>
          <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {commit.author}
            {commit.date ? ` · ${commit.date.slice(0, 10)}` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Repository card
// ---------------------------------------------------------------------------

function pullState(status: RepoStatus): { canPull: boolean; label: string; hint: string | null } {
  if (status.detached) {
    return { canPull: false, label: "Pull", hint: "Detached HEAD: check out a branch first" };
  }
  if (status.upstream === null) {
    return { canPull: false, label: "Pull", hint: "No upstream branch is set for this branch" };
  }
  if (status.upstreamGone) {
    return { canPull: false, label: "Pull", hint: "The upstream branch was deleted on the remote" };
  }
  if (status.ahead > 0 && status.behind > 0) {
    return {
      canPull: false,
      label: "Pull",
      hint: `Diverged (↑${status.ahead} ↓${status.behind}): a fast-forward pull cannot apply. Merge or rebase by hand.`,
    };
  }
  if (status.behind > 0) {
    return { canPull: true, label: `Pull ↓${status.behind}`, hint: null };
  }
  return { canPull: false, label: "Nothing to pull", hint: null };
}

function RepoCard({
  rpc,
  target,
  repo,
  rootPath,
  environmentId,
  onChanged,
  pulling,
  pullingAll,
  onPull,
}: {
  rpc: Rpc;
  target: NestedGitTarget;
  repo: OverviewRepo;
  rootPath: string;
  environmentId: string | null;
  onChanged: () => void;
  pulling: boolean;
  pullingAll: boolean;
  onPull: (repoPath: string) => Promise<void>;
}) {
  const [panel, setPanel] = useState<PanelKind | null>(null);
  const status = repo.status;
  const name = displayRepoName(repo, rootPath);
  const togglePanel = (kind: PanelKind) => setPanel((prev) => (prev === kind ? null : kind));
  const pullInfo = status ? pullState(status) : null;

  const panelButtons: { kind: PanelKind; label: string; icon: string }[] = [
    { kind: "diff", label: "Diff", icon: "FileDiff" },
    { kind: "branches", label: "Branches", icon: "GitBranch" },
    { kind: "commit", label: "Commit", icon: "Check" },
    { kind: "history", label: "History", icon: "History" },
  ];

  return (
    <section className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <Icon name="FolderGit2" className="size-4 shrink-0 text-muted-foreground" />
        <h3 className="min-w-0 truncate text-sm font-semibold" title={repo.path}>
          {name}
        </h3>
        {repo.relativePath === "." ? <Badge>root</Badge> : null}
        {repo.kind === "bare" ? <Badge>bare</Badge> : null}
        <span className="flex-1" />
        {!repo.ok || !status ? (
          <Badge tone="bad">inaccessible</Badge>
        ) : status.clean ? (
          <Badge tone="good">clean</Badge>
        ) : (
          <Badge tone="warn">dirty</Badge>
        )}
      </div>

      {!repo.ok || !status ? (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {repo.message ?? "git status failed for this repository."}
        </p>
      ) : (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            <Badge tone="info" title={status.upstream ? `Upstream: ${status.upstream}` : "No upstream"}>
              <Icon name="GitBranch" className="size-3" />
              {status.branch ?? (status.detached ? "detached HEAD" : "(no branch)")}
              {status.unborn ? " · unborn" : ""}
            </Badge>
            {status.ahead > 0 ? <Badge title="Commits ahead of upstream">↑ {status.ahead}</Badge> : null}
            {status.behind > 0 ? <Badge title="Commits behind upstream">↓ {status.behind}</Badge> : null}
            {status.upstreamGone ? <Badge tone="bad">upstream gone</Badge> : null}
            {status.staged > 0 ? <Badge tone="good">{status.staged} staged</Badge> : null}
            {status.unstaged > 0 ? <Badge tone="warn">{status.unstaged} unstaged</Badge> : null}
            {status.untracked > 0 ? <Badge>{status.untracked} untracked</Badge> : null}
            {status.conflicted > 0 ? <Badge tone="bad">{status.conflicted} conflicted</Badge> : null}
            {(status.insertions > 0 || status.deletions > 0) ? (
              <span className="text-muted-foreground">
                <span className="text-emerald-700 dark:text-emerald-300">+{status.insertions}</span>{" "}
                <span className="text-destructive">−{status.deletions}</span>
              </span>
            ) : null}
          </div>
          {status.headSubject ? (
            <p className="mt-1.5 truncate text-xs text-muted-foreground" title={status.headSubject}>
              <span className="font-mono">{status.headSha?.slice(0, 8)}</span> {status.headSubject}
            </p>
          ) : null}
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {panelButtons.map((button) => (
              <Button
                key={button.kind}
                variant={panel === button.kind ? "secondary" : "outline"}
                size="sm"
                aria-expanded={panel === button.kind}
                onClick={() => togglePanel(button.kind)}
              >
                <Icon name={button.icon} className="size-4" />
                {button.label}
              </Button>
            ))}
            {repo.kind === "worktree" && pullInfo !== null ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pulling || pullingAll || !pullInfo.canPull}
                  onClick={() => void onPull(repo.path)}
                >
                  <Icon name="Download" className="size-4" />
                  {pulling ? "Pulling…" : pullInfo.label}
                </Button>
                {pullInfo.hint !== null ? (
                  <span className="self-center text-xs text-muted-foreground">{pullInfo.hint}</span>
                ) : null}
              </>
            ) : null}
          </div>
          {panel === "diff" ? (
            <div className="mt-3">
              <DiffPanel rpc={rpc} target={target} repo={repo} environmentId={environmentId} />
            </div>
          ) : null}
          {panel === "branches" ? (
            <div className="mt-3">
              <BranchesPanel rpc={rpc} target={target} repo={repo} onChanged={onChanged} />
            </div>
          ) : null}
          {panel === "commit" ? (
            <div className="mt-3">
              <CommitPanel rpc={rpc} target={target} repo={repo} onChanged={onChanged} />
            </div>
          ) : null}
          {panel === "history" ? (
            <div className="mt-3">
              <HistoryPanel rpc={rpc} target={target} repo={repo} />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Overview (shared by the thread tab and the sidebar page)
// ---------------------------------------------------------------------------

function OverviewView({ target, active = true }: { target: NestedGitTarget; active?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const [overview, setOverview] = useState<OverviewOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [dirtyOnly, setDirtyOnly] = useState(false);
  const [pullingRepos, setPullingRepos] = useState<ReadonlySet<string>>(() => new Set());
  const [pullingAll, setPullingAll] = useState(false);
  const [pullFailures, setPullFailures] = useState<{ path: string; message: string }[]>([]);
  const pullAllInProgress = useRef(false);
  const pendingFetches = useRef<Promise<void[]> | null>(null);
  const requestId = useRef(0);

  const targetKey = JSON.stringify(target);
  const load = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const result = await rpc.call("overview", { target });
      if (id === requestId.current) {
        setOverview(result);
        setError(null);
      }
      return result;
    } catch (cause) {
      if (id === requestId.current) setError(errorText(cause));
      return null;
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [rpc, targetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const reload = useCallback(() => {
    setLoading(true);
    void load();
  }, [load]);
  useRealtime(CHANGED_CHANNEL, () => {
    if (!pullAllInProgress.current) reload();
  });

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (!pullAllInProgress.current) {
        const current = await load();
        if (cancelled || !active) return;

        const repositories = current?.repositories.filter((repo) => repo.ok && repo.kind === "worktree") ?? [];
        const queue = repositories.values();
        const worker = async () => {
          for (const repo of queue) {
            if (cancelled || pullAllInProgress.current) return;
            // Offline remotes and local-only repositories should not interrupt the other checks.
            await rpc.call("fetchRepo", { target, repoPath: repo.path, background: true }).catch(() => {});
          }
        };
        const fetching = Promise.all(
          Array.from({ length: Math.min(REMOTE_REFRESH_CONCURRENCY, repositories.length) }, worker),
        );
        pendingFetches.current = fetching;
        await fetching;
        if (pendingFetches.current === fetching) pendingFetches.current = null;
        if (repositories.length > 0 && !cancelled && !pullAllInProgress.current) await load();
      }
      if (!cancelled && active) timer = setTimeout(() => void refresh(), REMOTE_REFRESH_INTERVAL_MS);
    };
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      requestId.current += 1;
    };
  }, [active, load, rpc, targetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const repositories = overview?.repositories ?? [];
  const worktrees = repositories.filter((repo) => repo.ok && repo.kind === "worktree");
  const pullRepo = (repoPath: string) => rpc.call("pullRepo", { target, repoPath });
  const pullOne = async (repoPath: string) => {
    setPullingRepos((paths) => new Set(paths).add(repoPath));
    try {
      await runConfirmed(() => pullRepo(repoPath), reload);
    } finally {
      setPullingRepos((paths) => {
        const remaining = new Set(paths);
        remaining.delete(repoPath);
        return remaining;
      });
    }
  };

  const pullAll = async () => {
    if (pullAllInProgress.current) return;
    pullAllInProgress.current = true;
    setPullingAll(true);
    setPullFailures([]);
    const failures: { path: string; message: string }[] = [];
    try {
      await pendingFetches.current;
      for (const repo of worktrees) {
        try {
          const result = await pullRepo(repo.path);
          if (!result.ok) failures.push({ path: repo.relativePath, message: result.message });
        } catch (cause) {
          failures.push({ path: repo.relativePath, message: errorText(cause) });
        }
      }
      setPullFailures(failures);
      if (failures.length === 0) toast.success("Pull all finished.");
      await load();
    } finally {
      pullAllInProgress.current = false;
      setPullingAll(false);
    }
  };

  const environmentId = target.kind === "environment" ? target.environmentId : null;
  const needle = query.trim().toLowerCase();
  const visibleRepos = overview
    ? overview.repositories.filter((repo) => {
        if (dirtyOnly && repo.ok && repo.status?.clean) return false;
        if (needle === "") return true;
        const haystack = `${repo.relativePath} ${repo.path} ${repo.status?.branch ?? ""}`.toLowerCase();
        return haystack.includes(needle);
      })
    : [];

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="border-b border-border px-4 py-3 md:px-5">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-sm" title={overview?.rootPath ?? ""}>
            <span className="text-muted-foreground">Workspace </span>
            <span className="font-mono text-[13px]">{overview?.label ?? "…"}</span>
            {overview?.gitVersion ? (
              <span className="text-xs text-muted-foreground"> · {overview.gitVersion}</span>
            ) : null}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={pullingAll || pullingRepos.size > 0 || worktrees.length === 0}
            onClick={() => void pullAll()}
          >
            <Icon name="Download" className="size-4" />
            {pullingAll ? "Pulling all…" : "Pull all"}
          </Button>
          <Button variant="outline" size="sm" disabled={loading} onClick={reload}>
            <Icon name="RefreshCw" className="size-4" />
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
        {overview ? (
          <p className="mt-1.5 text-xs text-muted-foreground">
            {overview.totals.repositories} repositories · {overview.totals.dirty} dirty ·{" "}
            {overview.totals.clean} clean
            {overview.totals.inaccessible > 0 ? ` · ${overview.totals.inaccessible} inaccessible` : ""}
            {overview.totals.staged > 0 ? ` · ${overview.totals.staged} staged` : ""}
            {overview.totals.unstaged > 0 ? ` · ${overview.totals.unstaged} unstaged` : ""}
            {overview.totals.untracked > 0 ? ` · ${overview.totals.untracked} untracked` : ""}
            {overview.totals.conflicted > 0 ? ` · ${overview.totals.conflicted} conflicted` : ""}
            {" · "}scanned {overview.scannedDirs} dirs
          </p>
        ) : null}
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter by path or branch…"
            aria-label="Filter repositories"
            className="w-64"
          />
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <Checkbox checked={dirtyOnly} onCheckedChange={(checked) => setDirtyOnly(checked === true)} />
            Dirty only
          </label>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-5">
        <div className="mx-auto w-full max-w-4xl space-y-3">
          {pullFailures.length > 0 ? (
            <div role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
              <p>Pull failed for the following repositories.</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {pullFailures.map(({ path, message }) => (
                  <li key={path}><span className="font-medium">{path}</span> — {message}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {error ? (
            <div role="alert" className="space-y-2">
              <p className="text-sm text-destructive">{error}</p>
              <Button variant="outline" size="sm" onClick={reload}>
                Retry
              </Button>
            </div>
          ) : overview === null ? (
            <EmptyState>Discovering nested repositories on the host…</EmptyState>
          ) : (
            <>
              {overview.message ? (
                <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {overview.message}
                </p>
              ) : null}
              {overview.truncated ? (
                <p className="rounded-md border border-amber-600/40 bg-amber-600/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
                  Discovery stopped at the configured limits (depth / repository count / scanned
                  directories). Raise them in this plugin&apos;s settings if repositories are missing.
                </p>
              ) : null}
              {overview.repositories.length === 0 && !overview.message ? (
                <EmptyState>
                  No git repositories found under <span className="font-mono">{overview.rootPath}</span>. A
                  repository is any directory containing a <span className="font-mono">.git</span> entry.
                </EmptyState>
              ) : visibleRepos.length === 0 ? (
                <EmptyState>No repositories match the current filter.</EmptyState>
              ) : (
                visibleRepos.map((repo) => (
                  <RepoCard
                    key={repo.path}
                    rpc={rpc}
                    target={target}
                    repo={repo}
                    rootPath={overview.rootPath}
                    environmentId={environmentId}
                    onChanged={reload}
                    pulling={pullingRepos.has(repo.path)}
                    pullingAll={pullingAll}
                    onPull={pullOne}
                  />
                ))
              )}
              <p className="pt-1 text-xs text-muted-foreground">
                Git runs on the Host Daemon that owns these files. Branch switches, staging, and commits
                apply to one repository at a time. Tip: <code>bb nested-git repos</code> lists the same
                overview from a terminal.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread tab
// ---------------------------------------------------------------------------

function useNestedGitPanelActive(): boolean {
  const { open, selectedKey, tabs } = usePanelTabs();
  const selected = tabs.find((tab) => tab.key === selectedKey);
  return open && selected?.detail.kind === "plugin" &&
    selected.detail.pluginId === "nested-git" && selected.detail.tab.id === "nested-git";
}

function ThreadNestedGitTab({ environment }: ExperimentalThreadTabProps) {
  const active = useNestedGitPanelActive();
  if (!environment?.id) {
    return (
      <div className="px-4 py-6 md:px-5">
        <EmptyState>This thread has no environment, so there is no workspace to scan.</EmptyState>
      </div>
    );
  }
  return (
    <OverviewView
      key={environment.id}
      target={{ kind: "environment", environmentId: environment.id }}
      active={active}
    />
  );
}

// ---------------------------------------------------------------------------
// New Thread panel: pre-flight check of the workspace the composer points at
// ---------------------------------------------------------------------------

type ProjectSourceLike = { hostId: string; path: string; isDefault: boolean };

/**
 * The New Thread screen has no thread yet, so there is no environment to
 * read off a thread DTO: the workspace exists only as the composer's
 * live selection, and providers create the actual workspace on submit.
 * What can be known before sending, and is a faithful pre-flight check:
 * a reused environment, an unmanaged folder picked on a host, or the
 * project's source folder on the selected/default host. Anything else
 * (brand-new worktree/personal workspace) has no path to scan yet — the
 * panel says so instead of guessing.
 */
function NewThreadNestedGitPanel({ projectId: propsProjectId }: PluginNewThreadPanelProps) {
  const active = useNestedGitPanelActive();
  const composer = useComposer();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const selection = composer.selection;
  const environment = selection?.environment;
  const projectId = selection?.projectId ?? propsProjectId ?? null;

  const syncTarget: NestedGitTarget | null =
    environment?.type === "reuse"
      ? { kind: "environment", environmentId: environment.environmentId }
      : environment?.type === "host" &&
          environment.workspace.type === "unmanaged" &&
          environment.workspace.path &&
          environment.hostId
        ? { kind: "hostPath", hostId: environment.hostId, path: environment.workspace.path }
        : null;
  const syncNote =
    environment?.type === "reuse"
      ? "Reused environment currently selected in the composer."
      : syncTarget !== null
        ? "Unmanaged folder currently selected in the composer."
        : "";

  const resolutionKey = JSON.stringify({
    environment: environment ?? null,
    projectId,
    syncTarget,
  });
  const [asyncResolved, setAsyncResolved] = useState<{
    key: string;
    target: NestedGitTarget;
    note: string;
  } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  useEffect(() => {
    if (syncTarget !== null) return;
    let cancelled = false;
    void (async () => {
      try {
        // Project sources give the project's folder on each host — the
        // pre-flight root for project-default, managed-worktree and
        // provider selections alike.
        let sources: ProjectSourceLike[] = [];
        if (projectId) {
          const project = await sdk.projects.get({ projectId });
          if (project.kind === "standard") sources = project.sources;
        }
        if (cancelled) return;

        if (
          environment?.type === "host" &&
          environment.workspace.type === "unmanaged" &&
          environment.workspace.path
        ) {
          const path = environment.workspace.path;
          let hostId = environment.hostId ?? sources.find((s) => s.path === path)?.hostId;
          if (!hostId) {
            const config = (await sdk.system.config()) as { primaryHostId?: string | null };
            hostId = config.primaryHostId ?? undefined;
          }
          if (!hostId) {
            const hosts = await sdk.hosts.list();
            hostId = hosts.find((h) => h.status === "connected")?.id ?? hosts[0]?.id;
          }
          if (hostId) {
            setAsyncResolved({
              key: resolutionKey,
              target: { kind: "hostPath", hostId, path },
              note: "Unmanaged folder currently selected in the composer.",
            });
            return;
          }
        }

        if (sources.length > 0) {
          const preferredHostId =
            environment?.type === "host"
              ? environment.hostId
              : environment?.type === "provider" && environment.machine?.type === "existing"
                ? environment.machine.hostId
                : undefined;
          const source =
            sources.find((s) => preferredHostId !== undefined && s.hostId === preferredHostId) ??
            sources.find((s) => s.isDefault) ??
            sources[0]!;
          setAsyncResolved({
            key: resolutionKey,
            target: { kind: "hostPath", hostId: source.hostId, path: source.path },
            note:
              preferredHostId !== undefined && source.hostId === preferredHostId
                ? "Project folder on the host selected in the composer."
                : "Project folder on the project's default host. This is the checkout the new task will be based on — check it for uncommitted work before sending.",
          });
          return;
        }
        setFailedKey(resolutionKey);
      } catch {
        if (!cancelled) setFailedKey(resolutionKey);
      }
    })();
    return () => {
      cancelled = true;
    };
    // environment/projectId are captured via resolutionKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolutionKey, sdk]);

  const asyncTarget =
    asyncResolved !== null && asyncResolved.key === resolutionKey ? asyncResolved : null;
  const target = syncTarget ?? asyncTarget?.target ?? null;
  const note = syncTarget !== null ? syncNote : (asyncTarget?.note ?? "");
  const unresolved = failedKey === resolutionKey;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-border px-4 py-3">
        <p className="text-sm text-muted-foreground">
          Pre-flight check: uncommitted work in the workspace this task will start in, before you send.{` `}
          {note}
        </p>
      </div>
      <div className="min-h-0 flex-1">
        {target !== null ? (
          <OverviewView key={JSON.stringify(target)} target={target} active={active} />
        ) : unresolved ? (
          <div className="space-y-3 px-4 py-6">
            <EmptyState>
              This selection creates a fresh workspace on submit (worktree or personal), so there is no
              existing folder to scan yet. Pick <strong>Reuse</strong> or an unmanaged folder in the
              environment picker above — or scan any host path from the Nested Git page.
            </EmptyState>
            <Button variant="outline" size="sm" onClick={() => navigate.toPluginPanel("nested-git", {})}>
              <Icon name="FolderGit2" className="size-4" />
              Open the Nested Git page
            </Button>
          </div>
        ) : (
          <div className="px-4 py-6">
            <EmptyState>Resolving the workspace selected in the composer…</EmptyState>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sidebar page: pick an environment, or a host + absolute path
// ---------------------------------------------------------------------------

interface EnvOption {
  id: string;
  name: string | null;
  path: string | null;
}
interface HostOption {
  id: string;
  name: string;
  status: string;
}

const STORAGE_PREFIX = "nested-git:target:";

function readPersistedTarget(storageKey: string): NestedGitTarget | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NestedGitTarget;
    if (parsed.kind === "environment" && typeof parsed.environmentId === "string") return parsed;
    if (
      parsed.kind === "hostPath" &&
      typeof parsed.hostId === "string" &&
      typeof parsed.path === "string"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

const selectClass =
  "h-9 rounded-md border border-input bg-background px-2 text-sm shadow-xs outline-none focus-visible:ring-1 focus-visible:ring-ring";

function NestedGitPage() {
  const sdk = useSdk();
  const [mode, setMode] = useState<"environment" | "hostPath">("environment");
  const [environments, setEnvironments] = useState<EnvOption[]>([]);
  const [hosts, setHosts] = useState<HostOption[]>([]);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [environmentId, setEnvironmentId] = useState("");
  const [hostId, setHostId] = useState("");
  const [hostPath, setHostPath] = useState("");

  const storageKey = `${STORAGE_PREFIX}last`;
  const [appliedTarget, setAppliedTarget] = useState<NestedGitTarget | null>(() =>
    readPersistedTarget(storageKey),
  );

  useEffect(() => {
    let cancelled = false;
    Promise.all([sdk.environments.list({ limit: 100 }), sdk.hosts.list()])
      .then(([envList, hostList]) => {
        if (cancelled) return;
        setEnvironments(envList);
        setHosts(hostList);
        setEnvironmentId((prev) => prev || envList[0]?.id || "");
        setHostId(
          (prev) =>
            prev ||
            hostList.find((host) => host.status === "connected")?.id ||
            hostList[0]?.id ||
            "",
        );
      })
      .catch((cause: unknown) => {
        if (!cancelled) setPickerError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [sdk]);

  const apply = () => {
    const target: NestedGitTarget =
      mode === "environment"
        ? { kind: "environment", environmentId }
        : { kind: "hostPath", hostId, path: hostPath.trim() };
    setAppliedTarget(target);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(target));
    } catch {
      // Persistence is a convenience; scanning works without it.
    }
  };

  const canApply =
    mode === "environment" ? environmentId !== "" : hostId !== "" && hostPath.trim() !== "";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-border px-4 py-3 md:px-5">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <label htmlFor="nested-git-mode" className="text-xs font-medium text-muted-foreground">
              Scope
            </label>
            <select
              id="nested-git-mode"
              className={selectClass}
              value={mode}
              onChange={(event) => setMode(event.target.value as "environment" | "hostPath")}
            >
              <option value="environment">Environment workspace</option>
              <option value="hostPath">Host daemon + path</option>
            </select>
          </div>
          {mode === "environment" ? (
            <div className="min-w-64 flex-1 space-y-1">
              <label htmlFor="nested-git-env" className="text-xs font-medium text-muted-foreground">
                Environment
              </label>
              <select
                id="nested-git-env"
                className={`${selectClass} w-full`}
                value={environmentId}
                onChange={(event) => setEnvironmentId(event.target.value)}
              >
                {environments.length === 0 ? <option value="">No environments</option> : null}
                {environments.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.name ?? env.path ?? env.id}
                    {env.path ? ` — ${env.path}` : ""}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <label htmlFor="nested-git-host" className="text-xs font-medium text-muted-foreground">
                  Host daemon
                </label>
                <select
                  id="nested-git-host"
                  className={selectClass}
                  value={hostId}
                  onChange={(event) => setHostId(event.target.value)}
                >
                  {hosts.length === 0 ? <option value="">No hosts</option> : null}
                  {hosts.map((host) => (
                    <option key={host.id} value={host.id}>
                      {host.name} ({host.status})
                    </option>
                  ))}
                </select>
              </div>
              <div className="min-w-64 flex-1 space-y-1">
                <label htmlFor="nested-git-path" className="text-xs font-medium text-muted-foreground">
                  Absolute path on that host
                </label>
                <Input
                  id="nested-git-path"
                  value={hostPath}
                  onChange={(event) => setHostPath(event.target.value)}
                  placeholder="/home/me/monorepo"
                  className="font-mono text-[13px]"
                />
              </div>
            </>
          )}
          <Button disabled={!canApply} onClick={apply}>
            <Icon name="Search" className="size-4" />
            Scan workspace
          </Button>
        </div>
        {pickerError ? (
          <p role="alert" className="mt-2 text-sm text-destructive">
            Could not load environments/hosts: {pickerError}
          </p>
        ) : null}
        <p className="mt-2 text-xs text-muted-foreground">
          The scan walks the chosen root recursively on its Host Daemon and reports every nested
          repository independently.
        </p>
      </div>
      <div className="min-h-0 flex-1">
        {appliedTarget ? (
          <OverviewView key={JSON.stringify(appliedTarget)} target={appliedTarget} />
        ) : (
          <div className="px-4 py-6 md:px-5">
            <EmptyState>Pick an environment (or a host and path), then choose “Scan workspace”.</EmptyState>
          </div>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "nested-git",
    title: "Nested Git",
    icon: "GitBranch",
    layout: "flush",
    useVisible: ({ environment }) => environment !== null,
    component: ThreadNestedGitTab,
  });
  app.slots.experimental_newThreadPanelAction({
    id: "nested-git",
    title: "Nested Git",
    icon: "GitBranch",
    layout: "flush",
    component: NewThreadNestedGitPanel,
  });
  app.slots.navPanel({
    id: "nested-git",
    title: "Nested Git",
    icon: "GitBranch",
    path: "nested-git",
    component: NestedGitPage,
  });
});
