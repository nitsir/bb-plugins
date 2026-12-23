// Host-side git work for Nested Git Discovery.
//
// This module runs inside the plugin's `bb.host` worker on the Host Daemon
// that owns the files. It discovers `.git` entries recursively under a root,
// then runs git per repository with execFile (never a shell). Parsers are
// pure and exported for tests; the operations shell out to `git` on PATH.

import { execFile } from "node:child_process";
import { mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  DiscoveredRepo,
  OperationOutput,
  RepoFile,
  RepoStatus,
} from "./contract";

export const DEFAULT_EXCLUDE_NAMES = [
  "node_modules",
  ".pnpm-store",
  ".venv",
  "venv",
  ".cache",
  ".turbo",
  ".next",
  "__pycache__",
  ".DS_Store",
] as const;

const MAX_SCANNED_DIRS = 50_000;
const MAX_STATUS_FILES = 500;
const MAX_PATCH_BYTES_PER_FILE = 256 * 1024;
const MAX_DIFF_BUFFER = 8 * 1024 * 1024;
const STATUS_CONCURRENCY = 6;

// ---------------------------------------------------------------------------
// git process plumbing
// ---------------------------------------------------------------------------

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the output was cut because it exceeded the buffer cap. */
  overflow: boolean;
  timedOut: boolean;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // A stray GIT_DIR from the daemon's own environment must never leak into
  // a repository we were explicitly asked about.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  env.LANGUAGE = "C";
  return env;
}

export function runGit(
  repoPath: string | null,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<GitRunResult> {
  // --literal-pathspecs: explicit file lists (stage/unstage/commit paths
  // coming from git status) must name literal files, never glob-expand —
  // a tracked file literally named `notes*.txt` must not also stage
  // `notes-old.txt`.
  const argv = [
    ...(repoPath === null ? [] : ["-C", repoPath]),
    "-c",
    "color.ui=false",
    "-c",
    "core.quotepath=false",
    "--literal-pathspecs",
    ...args,
  ];
  return new Promise((resolve) => {
    execFile(
      "git",
      argv,
      {
        encoding: "utf8",
        timeout: options.timeoutMs ?? 20_000,
        maxBuffer: options.maxBuffer ?? MAX_DIFF_BUFFER,
        signal: options.signal,
        env: gitEnv(),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr, overflow: false, timedOut: false });
          return;
        }
        const code =
          typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code as number)
            : -1;
        const message = error.message ?? "";
        if (message.includes("ENOENT") || message.includes("spawn git")) {
          resolve({
            code: -1,
            stdout: "",
            stderr: "git executable not found on this host (looked for `git` on PATH)",
            overflow: false,
            timedOut: false,
          });
          return;
        }
        resolve({
          code,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          overflow:
            (error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          timedOut: Boolean((error as { killed?: unknown }).killed) &&
            message.includes("ETIMEDOUT") === false
              ? message.includes("timed out") || code === -1
              : false,
        });
      },
    );
  });
}

async function gitVersion(signal?: AbortSignal): Promise<string | null> {
  const run = await runGit(null, ["--version"], { signal, timeoutMs: 5_000 });
  if (run.code !== 0) return null;
  return run.stdout.trim() || null;
}

function failureMessage(stderr: string, fallback: string): string {
  const cleaned = stderr
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 6)
    .join("\n");
  return (cleaned || fallback).slice(0, 2000);
}

function operation(
  ok: boolean,
  message: string,
  extra: Partial<OperationOutput> = {},
): OperationOutput {
  return { ok, message, sha: null, branch: null, ...extra };
}

/**
 * The authority check every repository operation runs first. A lexical
 * `repoPath`-under-`rootPath` test (the server also does one) is not
 * enough: `git -C <subdir>` silently operates on the parent repository,
 * and a symlink inside the workspace can point outside it. So
 * canonicalize both paths (resolving symlinks), require the repository
 * inside the workspace root, and require git's own repository root
 * (`--show-toplevel`, or the git dir for a bare repo) to be exactly the
 * canonical repo path. Anything else is refused before git mutates
 * anything.
 */
export type RepoRootCheck =
  | { ok: true; bare: boolean }
  | { ok: false; message: string };

function isWithinCanonicalRoot(canonicalRoot: string, canonicalPath: string): boolean {
  if (canonicalPath === canonicalRoot) return true;
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  return canonicalPath.startsWith(prefix);
}

export async function checkRepoRoot(
  repoPath: string,
  rootPath: string,
  signal?: AbortSignal,
): Promise<RepoRootCheck> {
  let canonicalRepo: string;
  try {
    canonicalRepo = await realpath(repoPath);
  } catch {
    return { ok: false, message: `Repository path does not exist on this host: ${repoPath}` };
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(rootPath);
  } catch {
    return { ok: false, message: `Workspace root does not exist on this host: ${rootPath}` };
  }
  if (!isWithinCanonicalRoot(canonicalRoot, canonicalRepo)) {
    return {
      ok: false,
      message: `Repository path resolves outside the workspace root (${rootPath}): ${repoPath}`,
    };
  }
  const bareRun = await runGit(repoPath, ["rev-parse", "--is-bare-repository"], { signal });
  if (bareRun.code === 0 && bareRun.stdout.trim() === "true") {
    const gitDirRun = await runGit(repoPath, ["rev-parse", "--absolute-git-dir"], { signal });
    if (gitDirRun.code !== 0) {
      return { ok: false, message: failureMessage(gitDirRun.stderr, `Not a git repository: ${repoPath}`) };
    }
    let canonicalGitDir: string;
    try {
      canonicalGitDir = await realpath(gitDirRun.stdout.trim());
    } catch {
      return { ok: false, message: `Not a git repository: ${repoPath}` };
    }
    if (canonicalGitDir !== canonicalRepo) {
      return {
        ok: false,
        message: `${repoPath} is not itself a repository root (git dir: ${gitDirRun.stdout.trim()}); pass the repository root`,
      };
    }
    return { ok: true, bare: true };
  }
  const topRun = await runGit(repoPath, ["rev-parse", "--show-toplevel"], { signal });
  if (topRun.code !== 0) {
    return { ok: false, message: failureMessage(topRun.stderr, `Not a git repository: ${repoPath}`) };
  }
  let canonicalTop: string;
  try {
    canonicalTop = await realpath(topRun.stdout.trim());
  } catch {
    return { ok: false, message: `Not a git repository: ${repoPath}` };
  }
  if (canonicalTop !== canonicalRepo) {
    return {
      ok: false,
      message: `${repoPath} is inside the repository at ${topRun.stdout.trim()}; pass that repository root instead`,
    };
  }
  return { ok: true, bare: false };
}

// ---------------------------------------------------------------------------
// Recursive .git discovery
// ---------------------------------------------------------------------------

export interface DiscoverOptions {
  maxDepth: number;
  maxRepositories: number;
  excludeNames: readonly string[];
}

export type DiscoverResult =
  Awaited<ReturnType<typeof discoverRepositories>>;

export async function discoverRepositories(
  rootPath: string,
  options: DiscoverOptions,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  message: string | null;
  rootPath: string;
  repositories: DiscoveredRepo[];
  truncated: boolean;
  scannedDirs: number;
  gitVersion: string | null;
}> {
  const version = await gitVersion(signal);
  let rootStat;
  try {
    rootStat = await stat(rootPath);
  } catch {
    return {
      ok: false,
      message: `Root path does not exist on this host: ${rootPath}`,
      rootPath,
      repositories: [],
      truncated: false,
      scannedDirs: 0,
      gitVersion: version,
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      message: `Root path is not a directory on this host: ${rootPath}`,
      rootPath,
      repositories: [],
      truncated: false,
      scannedDirs: 0,
      gitVersion: version,
    };
  }

  const exclude = new Set(options.excludeNames);
  const repositories: DiscoveredRepo[] = [];
  const found = new Set<string>();
  let truncated = false;
  let scannedDirs = 0;

  const record = (dir: string, kind: DiscoveredRepo["kind"]) => {
    if (found.has(dir)) return;
    if (repositories.length >= options.maxRepositories) {
      truncated = true;
      return;
    }
    found.add(dir);
    const relative = path.relative(rootPath, dir);
    repositories.push({ path: dir, relativePath: relative === "" ? "." : relative, kind });
  };

  const isBareRepoDir = async (dir: string): Promise<boolean> => {
    try {
      const entries = await readdir(dir);
      if (!entries.includes("HEAD")) return false;
      return entries.includes("objects") || entries.includes("refs");
    } catch {
      return false;
    }
  };

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (signal?.aborted || truncated) return;
    scannedDirs += 1;
    if (scannedDirs > MAX_SCANNED_DIRS) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip its subtree
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    // A `.git` directory (normal repo) or file (worktree/submodule gitdir
    // pointer) at this level makes `dir` itself a repository root.
    if (entries.some((entry) => entry.name === ".git" && (entry.isDirectory() || entry.isFile()))) {
      record(dir, "worktree");
    }

    if (depth >= options.maxDepth) return;
    for (const entry of entries) {
      if (signal?.aborted || truncated) return;
      if (entry.name === ".git") continue; // never descend into git internals
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (exclude.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (entry.name.endsWith(".git") && (await isBareRepoDir(child))) {
        record(child, "bare");
        continue;
      }
      // Continue below a repository root: a nested repo can live inside
      // another one (an inner clone, a submodule, a fixture).
      await walk(child, depth + 1);
    }
  };

  await walk(rootPath, 0);
  repositories.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return {
    ok: true,
    message: null,
    rootPath,
    repositories,
    truncated,
    scannedDirs,
    gitVersion: version,
  };
}

// ---------------------------------------------------------------------------
// Status parsing (pure)
// ---------------------------------------------------------------------------

export interface BranchHeader {
  branch: string | null;
  upstream: string | null;
  upstreamGone: boolean;
  ahead: number;
  behind: number;
  detached: boolean;
  unborn: boolean;
}

export function parseBranchHeader(headerLine: string): BranchHeader {
  const empty: BranchHeader = {
    branch: null,
    upstream: null,
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    detached: false,
    unborn: false,
  };
  const body = headerLine.startsWith("## ") ? headerLine.slice(3) : headerLine;
  const unborn = body.match(/^No commits yet on (.+)$/);
  if (unborn) return { ...empty, branch: unborn[1] ?? null, unborn: true };
  if (body.startsWith("HEAD (no branch)") || body === "HEAD") {
    return { ...empty, detached: true };
  }
  const [refPart, ...tracking] = body.split(" [");
  const [branchPart, upstreamPart] = (refPart ?? "").split("...");
  const result: BranchHeader = {
    ...empty,
    branch: branchPart && branchPart.length > 0 ? branchPart : null,
    upstream: upstreamPart && upstreamPart.length > 0 ? upstreamPart : null,
  };
  const trackingText = tracking.join(" [").replace(/\]$/, "");
  if (trackingText === "gone") result.upstreamGone = true;
  const ahead = trackingText.match(/ahead (\d+)/);
  const behind = trackingText.match(/behind (\d+)/);
  if (ahead) result.ahead = Number(ahead[1]);
  if (behind) result.behind = Number(behind[1]);
  return result;
}

const UNMERGED_CODES = new Set(["DD", "AA", "UU", "AU", "UA", "DU", "UD"]);

export function parsePorcelainStatus(
  raw: string,
  maxFiles = MAX_STATUS_FILES,
): {
  header: BranchHeader;
  files: RepoFile[];
  filesTruncated: boolean;
  /** Totals over every token, including files beyond the list cap. */
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number };
} {
  const tokens = raw.split("\0");
  let header: BranchHeader = {
    branch: null,
    upstream: null,
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    detached: false,
    unborn: false,
  };
  const files: RepoFile[] = [];
  let filesTruncated = false;
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token === "") continue;
    if (token.startsWith("## ")) {
      header = parseBranchHeader(token);
      continue;
    }
    if (token.length < 3) continue;
    const indexStatus = token[0] ?? " ";
    const worktreeStatus = token[1] ?? " ";
    const filePath = token.slice(3);
    let originalPath: string | null = null;
    if (indexStatus === "R" || indexStatus === "C" || worktreeStatus === "R" || worktreeStatus === "C") {
      // With -z the rename pair is two NUL-separated fields, destination
      // first (the reverse of the non-z "from -> to" rendering).
      originalPath = tokens[i + 1] ?? null;
      i += 1;
    }
    const xy = `${indexStatus}${worktreeStatus}`;
    const untracked = indexStatus === "?" && worktreeStatus === "?";
    if (untracked) counts.untracked += 1;
    else if (UNMERGED_CODES.has(xy)) counts.conflicted += 1;
    else {
      if (indexStatus !== " ") counts.staged += 1;
      if (worktreeStatus !== " ") counts.unstaged += 1;
    }
    const file: RepoFile = {
      path: filePath,
      indexStatus: untracked ? null : indexStatus,
      worktreeStatus: untracked ? null : worktreeStatus,
      originalPath,
      kind: untracked ? "untracked" : UNMERGED_CODES.has(xy) ? "conflicted" : "tracked",
    };
    if (files.length < maxFiles) files.push(file);
    else filesTruncated = true;
  }
  return { header, files, filesTruncated, counts };
}

export function countStatusFiles(files: RepoFile[]): {
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
} {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  for (const file of files) {
    if (file.kind === "untracked") {
      untracked += 1;
      continue;
    }
    if (file.kind === "conflicted") {
      conflicted += 1;
      continue;
    }
    if (file.indexStatus !== null && file.indexStatus !== " ") staged += 1;
    if (file.worktreeStatus !== null && file.worktreeStatus !== " ") unstaged += 1;
  }
  return { staged, unstaged, untracked, conflicted };
}

export function parseShortstat(text: string): { insertions: number; deletions: number } {
  const insertions = text.match(/(\d+) insertion/);
  const deletions = text.match(/(\d+) deletion/);
  return {
    insertions: insertions ? Number(insertions[1]) : 0,
    deletions: deletions ? Number(deletions[1]) : 0,
  };
}

// ---------------------------------------------------------------------------
// Diff splitting (pure)
// ---------------------------------------------------------------------------

export interface SplitDiffFile {
  path: string;
  patch: string;
  binary: boolean;
}

export function splitUnifiedDiff(text: string): SplitDiffFile[] {
  if (text.trim() === "") return [];
  const chunks: string[] = [];
  let current: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ") && current.length > 0) {
      chunks.push(current.join("\n"));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return chunks
    .map((patch) => {
      const lines = patch.split("\n");
      let filePath: string | null = null;
      for (const line of lines) {
        const plus = line.match(/^\+\+\+ b\/(.+)$/);
        if (plus) {
          filePath = plus[1] ?? null;
          break;
        }
        const minus = line.match(/^--- a\/(.+)$/);
        if (minus && filePath === null) filePath = minus[1] ?? null;
      }
      if (filePath === null) {
        const header = lines[0]?.match(/^diff --git a\/(.+) b\/(.+)$/);
        filePath = header?.[2] ?? header?.[1] ?? "unknown";
      }
      return {
        path: filePath,
        patch: patch.endsWith("\n") ? patch : `${patch}\n`,
        binary: lines.some((line) => line.startsWith("Binary files ") && line.endsWith("differ")),
      };
    })
    .filter((file) => file.patch.trim().length > 0);
}

function capPatch(patch: string): { patch: string; truncated: boolean } {
  if (Buffer.byteLength(patch, "utf8") <= MAX_PATCH_BYTES_PER_FILE) {
    return { patch, truncated: false };
  }
  // Slice on a character boundary close to the byte cap; byte-exactness of
  // the cut does not matter because the UI flags the file as truncated.
  return { patch: `${patch.slice(0, MAX_PATCH_BYTES_PER_FILE)}\n… (patch truncated)`, truncated: true };
}

// ---------------------------------------------------------------------------
// Per-repository operations
// ---------------------------------------------------------------------------

export type StatusResult =
  | { path: string; ok: true; message: null; status: RepoStatus }
  | { path: string; ok: false; message: string; status: null };

async function statusForRepo(
  repoPath: string,
  rootPath: string,
  signal?: AbortSignal,
): Promise<StatusResult> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) {
    return { path: repoPath, ok: false, message: rootCheck.message, status: null };
  }
  if (rootCheck.bare) {
    const head = await runGit(repoPath, ["rev-parse", "HEAD"], { signal });
    return {
      path: repoPath,
      ok: true,
      message: null,
      status: {
        branch: null,
        upstream: null,
        upstreamGone: false,
        ahead: 0,
        behind: 0,
        detached: false,
        unborn: head.code !== 0,
        clean: true,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
        insertions: 0,
        deletions: 0,
        headSha: head.code === 0 ? head.stdout.trim() : null,
        headSubject: null,
        files: [],
        filesTruncated: false,
      },
    };
  }

  const statusRun = await runGit(
    repoPath,
    ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=normal"],
    { signal },
  );
  if (statusRun.code !== 0) {
    return {
      path: repoPath,
      ok: false,
      message: failureMessage(statusRun.stderr, `git status failed in ${repoPath}`),
      status: null,
    };
  }
  const parsed = parsePorcelainStatus(statusRun.stdout);
  const counts = parsed.counts;

  const headRun = await runGit(repoPath, ["log", "-1", "--format=%H%x1f%s"], { signal });
  const hasHead = headRun.code === 0 && headRun.stdout.trim().length > 0;
  const [headSha, headSubject] = hasHead
    ? (headRun.stdout.trim().split("\x1f") as [string, string?])
    : [null, null];

  const shortstatRun = hasHead
    ? await runGit(repoPath, ["diff", "--shortstat", "HEAD"], { signal })
    : await runGit(repoPath, ["diff", "--cached", "--shortstat"], { signal });
  const { insertions, deletions } = parseShortstat(shortstatRun.stdout);

  const clean =
    counts.staged === 0 && counts.unstaged === 0 && counts.untracked === 0 && counts.conflicted === 0;

  return {
    path: repoPath,
    ok: true,
    message: null,
    status: {
      branch: parsed.header.branch,
      upstream: parsed.header.upstream,
      upstreamGone: parsed.header.upstreamGone,
      ahead: parsed.header.ahead,
      behind: parsed.header.behind,
      detached: parsed.header.detached,
      unborn: parsed.header.unborn,
      clean,
      staged: counts.staged,
      unstaged: counts.unstaged,
      untracked: counts.untracked,
      conflicted: counts.conflicted,
      insertions,
      deletions,
      headSha: headSha ?? null,
      headSubject: headSubject ? headSubject.slice(0, 500) : null,
      files: parsed.files,
      filesTruncated: parsed.filesTruncated,
    },
  };
}

export async function statusForRepositories(
  rootPath: string,
  repositories: readonly string[],
  signal?: AbortSignal,
): Promise<StatusResult[]> {
  const results: StatusResult[] = new Array(repositories.length) as StatusResult[];
  let next = 0;
  const workers = Array.from({ length: Math.min(STATUS_CONCURRENCY, repositories.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= repositories.length) return;
      const repoPath = repositories[index] as string;
      results[index] = await statusForRepo(repoPath, rootPath, signal).catch((error: unknown) => ({
        path: repoPath,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        status: null,
      }));
    }
  });
  await Promise.all(workers);
  return results;
}

const NAME_STATUS_LABELS: Record<string, string> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "typechange",
  U: "unmerged",
};

async function untrackedFiles(repoPath: string, signal?: AbortSignal): Promise<string[]> {
  const run = await runGit(repoPath, ["ls-files", "--others", "--exclude-standard", "-z"], { signal });
  if (run.code !== 0) return [];
  return run.stdout.split("\0").filter((line) => line.length > 0);
}

async function untrackedPatch(
  repoPath: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<{ patch: string; binary: boolean; truncated: boolean }> {
  const run = await runGit(repoPath, ["diff", "--no-index", "--", "/dev/null", filePath], {
    signal,
    timeoutMs: 10_000,
  });
  const raw = run.stdout;
  const binary = raw.includes("Binary files ") && raw.includes("differ");
  if (raw.trim() === "") {
    return { patch: "", binary, truncated: false };
  }
  const capped = capPatch(raw);
  return { patch: capped.patch, binary, truncated: capped.truncated };
}

export async function diffForRepo(
  repoPath: string,
  rootPath: string,
  filePath: string | null,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  message: string | null;
  repoPath: string;
  files: { path: string; status: string; patch: string; binary: boolean; truncated: boolean }[];
  totalFiles: number;
  truncated: boolean;
}> {
  const empty = (message: string) => ({
    ok: false,
    message,
    repoPath,
    files: [],
    totalFiles: 0,
    truncated: false,
  });

  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) return empty(rootCheck.message);

  const headCheck = await runGit(repoPath, ["rev-parse", "--verify", "-q", "HEAD"], { signal });
  const hasHead = headCheck.code === 0;
  const untracked = await untrackedFiles(repoPath, signal);

  // Cheap changed-file list first so the UI can show grouping even when a
  // patch is too large to materialize.
  const nameStatusArgs = hasHead
    ? ["diff", "--name-status", "-z", "HEAD", "--"]
    : ["diff", "--name-status", "-z", "--cached", "--"];
  const nameStatusRun = await runGit(repoPath, nameStatusArgs, { signal });
  if (nameStatusRun.code !== 0 && !hasHead) {
    return empty(failureMessage(nameStatusRun.stderr, `git diff failed in ${repoPath}`));
  }
  const trackedEntries: { path: string; status: string }[] = [];
  if (nameStatusRun.code === 0) {
    const tokens = nameStatusRun.stdout.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
      const codeToken = tokens[i];
      if (!codeToken) continue;
      const letter = codeToken[0] ?? "";
      const dest = (letter === "R" || letter === "C" ? tokens[i + 2] : tokens[i + 1]) ?? "";
      if (letter === "R" || letter === "C") i += 2;
      else i += 1;
      if (dest) {
        trackedEntries.push({ path: dest, status: NAME_STATUS_LABELS[letter] ?? letter });
      }
    }
  }

  if (filePath !== null) {
    const isTracked = trackedEntries.some((entry) => entry.path === filePath);
    const isUntracked = untracked.includes(filePath);
    if (!isTracked && !isUntracked) {
      return empty(`File is not in the uncommitted diff of ${repoPath}: ${filePath}`);
    }
    if (isUntracked && !isTracked) {
      const { patch, binary, truncated } = await untrackedPatch(repoPath, filePath, signal);
      return {
        ok: true,
        message: null,
        repoPath,
        files: [{ path: filePath, status: "untracked", patch, binary, truncated }],
        totalFiles: trackedEntries.length + untracked.length,
        truncated: false,
      };
    }
    const args = hasHead
      ? ["diff", "--no-color", "HEAD", "--", filePath]
      : ["diff", "--no-color", "--cached", "--", filePath];
    const run = await runGit(repoPath, args, { signal });
    if (run.code !== 0) return empty(failureMessage(run.stderr, "git diff failed"));
    const parts = splitUnifiedDiff(run.stdout);
    const part = parts[0];
    if (!part) {
      return {
        ok: true,
        message: null,
        repoPath,
        files: [],
        totalFiles: trackedEntries.length + untracked.length,
        truncated: false,
      };
    }
    const capped = capPatch(part.patch);
    return {
      ok: true,
      message: null,
      repoPath,
      files: [
        {
          path: part.path,
          status: trackedEntries.find((entry) => entry.path === filePath)?.status ?? "modified",
          patch: capped.patch,
          binary: part.binary,
          truncated: capped.truncated,
        },
      ],
      totalFiles: trackedEntries.length + untracked.length,
      truncated: capped.truncated,
    };
  }

  // Whole-repo diff: tracked changes in one call, split per file; then each
  // untracked file gets a synthesized /dev/null patch.
  const diffArgs = hasHead
    ? ["diff", "--no-color", "HEAD", "--"]
    : ["diff", "--no-color", "--cached", "--"];
  const diffRun = await runGit(repoPath, diffArgs, { signal });
  let truncated = false;
  let trackedParts: SplitDiffFile[] = [];
  if (diffRun.overflow) {
    truncated = true;
    trackedParts = splitUnifiedDiff(diffRun.stdout);
  } else if (diffRun.code === 0) {
    trackedParts = splitUnifiedDiff(diffRun.stdout);
  } else {
    return empty(failureMessage(diffRun.stderr, `git diff failed in ${repoPath}`));
  }
  // On an unborn HEAD the worktree-vs-index diff matters too; merge its
  // files (cached parts already cover new staged files).
  if (!hasHead) {
    const worktreeRun = await runGit(repoPath, ["diff", "--no-color", "--"], { signal });
    if (worktreeRun.code === 0) {
      const extra = splitUnifiedDiff(worktreeRun.stdout);
      const byPath = new Map(trackedParts.map((part) => [part.path, part]));
      for (const part of extra) byPath.set(part.path, part);
      trackedParts = [...byPath.values()];
    }
  }

  const statusByPath = new Map(trackedEntries.map((entry) => [entry.path, entry.status]));
  const files: { path: string; status: string; patch: string; binary: boolean; truncated: boolean }[] = [];
  for (const part of trackedParts) {
    const capped = capPatch(part.patch);
    files.push({
      path: part.path,
      status: statusByPath.get(part.path) ?? "modified",
      patch: capped.patch,
      binary: part.binary,
      truncated: capped.truncated || truncated,
    });
  }
  let budget = files.length;
  for (const candidate of untracked) {
    if (budget >= 2000) break;
    const { patch, binary, truncated: fileTruncated } = await untrackedPatch(repoPath, candidate, signal);
    files.push({ path: candidate, status: "untracked", patch, binary, truncated: fileTruncated });
    budget += 1;
  }
  if (untracked.length > 0 && files.length >= 2000) truncated = true;

  return {
    ok: true,
    message: null,
    repoPath,
    files,
    totalFiles: trackedEntries.length + untracked.length,
    truncated,
  };
}

export async function branchesForRepo(
  repoPath: string,
  rootPath: string,
  query: string | null,
  limit: number,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  message: string | null;
  local: { name: string; current: boolean; upstream: string | null; headSha: string | null }[];
  remote: { name: string; switchTarget: string | null }[];
  truncated: boolean;
}> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) {
    return { ok: false, message: rootCheck.message, local: [], remote: [], truncated: false };
  }
  const localRun = await runGit(
    repoPath,
    ["branch", "--format=%(refname:short)%1f%(HEAD)%1f%(upstream:short)%1f%(objectname)"],
    { signal },
  );
  if (localRun.code !== 0) {
    return {
      ok: false,
      message: failureMessage(localRun.stderr, `git branch failed in ${repoPath}`),
      local: [],
      remote: [],
      truncated: false,
    };
  }
  let local = localRun.stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [name = "", head = "", upstream = "", sha = ""] = line.split("\x1f");
      return {
        name,
        current: head.trim() === "*",
        upstream: upstream.trim().length > 0 ? upstream.trim() : null,
        headSha: sha.trim().length > 0 ? sha.trim() : null,
      };
    });
  const remoteRun = await runGit(repoPath, ["branch", "-r", "--format=%(refname:short)"], { signal });
  let remote: { name: string; switchTarget: string | null }[] = [];
  if (remoteRun.code === 0) {
    remote = remoteRun.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.endsWith("/HEAD"))
      .map((name) => {
        const slash = name.indexOf("/");
        return {
          name,
          switchTarget: slash > 0 && slash < name.length - 1 ? name.slice(slash + 1) : null,
        };
      });
  }
  if (query) {
    const needle = query.toLowerCase();
    local = local.filter((branch) => branch.name.toLowerCase().includes(needle));
    remote = remote.filter((branch) => branch.name.toLowerCase().includes(needle));
  }
  const truncated = local.length > limit || remote.length > limit;
  const localNames = new Set(local.map((branch) => branch.name));
  return {
    ok: true,
    message: null,
    local: local.slice(0, limit),
    remote: remote
      .filter((branch) => branch.switchTarget === null || !localNames.has(branch.switchTarget))
      .slice(0, limit),
    truncated,
  };
}

export async function historyForRepo(
  repoPath: string,
  rootPath: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  message: string | null;
  commits: { sha: string; subject: string; author: string; date: string | null }[];
}> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) {
    return { ok: false, message: rootCheck.message, commits: [] };
  }
  const run = await runGit(
    repoPath,
    ["log", `--format=%H%x1f%s%x1f%an%x1f%cI`, "-n", String(limit)],
    { signal },
  );
  if (run.code !== 0) {
    // An unborn branch has no history; that is an empty list, not an error.
    if (run.stderr.includes("does not have any commits") || run.stderr.includes("unknown revision") || run.stderr.includes("ambiguous argument")) {
      return { ok: true, message: null, commits: [] };
    }
    return {
      ok: false,
      message: failureMessage(run.stderr, `git log failed in ${repoPath}`),
      commits: [],
    };
  }
  const commits = run.stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [sha = "", subject = "", author = "", date = ""] = line.split("\x1f");
      return {
        sha: sha.trim(),
        subject: subject.trim(),
        author: author.trim(),
        date: date.trim().length > 0 ? date.trim() : null,
      };
    })
    .filter((commit) => commit.sha.length > 0);
  return { ok: true, message: null, commits };
}

// ---------------------------------------------------------------------------
// Validation helpers and mutations
// ---------------------------------------------------------------------------

export function validateRepoRelativePath(candidate: string): string | null {
  if (candidate.length === 0) return "path is empty";
  if (candidate.includes("\0")) return "path contains NUL";
  if (candidate.startsWith("-")) return `path must not start with '-': ${candidate}`;
  if (candidate.startsWith("/") || candidate.startsWith("\\") || /^[A-Za-z]:/.test(candidate)) {
    return `path must be relative to the repository: ${candidate}`;
  }
  const segments = candidate.split(/[\\/]+/);
  if (segments.some((segment) => segment === "..")) {
    return `path escapes the repository: ${candidate}`;
  }
  if (segments[0] === ".git") return `path points into .git internals: ${candidate}`;
  return null;
}

/**
 * Mirrors git-check-ref-format's --branch rules closely enough to reject
 * junk before invoking git; git itself remains the final authority.
 */
export function validateBranchName(name: string): string | null {
  if (name.length === 0) return "branch name is empty";
  if (name.length > 512) return "branch name is too long";
  if (name.startsWith("-")) return "branch name must not start with '-'";
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) {
    return `invalid branch name: ${name}`;
  }
  if (name.includes("..") || name.includes("@{") || name === "@") {
    return `invalid branch name: ${name}`;
  }
  if (/[\s~^:?*[\]\\]/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
    return `invalid branch name: ${name}`;
  }
  const segments = name.split("/");
  if (segments.some((segment) => segment.length === 0 || segment.startsWith(".") || segment.endsWith(".lock"))) {
    return `invalid branch name: ${name}`;
  }
  return null;
}

/**
 * Feed an explicit path list to git add / restore --staged in ONE call
 * via `--pathspec-from-file=<file> --pathspec-file-nul` (NUL-terminated
 * paths in a temp file). This removes OS argv limits for 1000-path
 * requests without batching — and git validates every pathspec before
 * touching the index, so a missing path fails the whole operation
 * atomically instead of leaving a partially updated index behind.
 * (A temp file rather than stdin: execFile's input delivery is not
 * reliable across Node versions, and a hung stdin would stall git.)
 */
async function withPathspecFile<T>(
  paths: readonly string[],
  use: (pathspecFile: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "nested-git-pathspec-"));
  try {
    const file = path.join(dir, "paths.bin");
    await writeFile(file, paths.map((candidate) => `${candidate}\0`).join(""), "utf8");
    return await use(file);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function pathspecFromFileArgs(pathspecFile: string): readonly string[] {
  return [`--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"];
}

export async function stagePaths(
  repoPath: string,
  rootPath: string,
  paths: readonly string[],
  staged: boolean,
  signal?: AbortSignal,
): Promise<OperationOutput> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) return operation(false, rootCheck.message);
  for (const candidate of paths) {
    const problem = validateRepoRelativePath(candidate);
    if (problem) return operation(false, `Refusing to stage: ${problem}`);
  }
  const run = await withPathspecFile(paths, (pathspecFile) =>
    runGit(
      repoPath,
      staged
        ? ["add", ...pathspecFromFileArgs(pathspecFile)]
        : ["restore", "--staged", ...pathspecFromFileArgs(pathspecFile)],
      { signal },
    ),
  );
  if (run.code !== 0) {
    return operation(
      false,
      failureMessage(run.stderr, staged ? "git add failed" : "git restore --staged failed"),
    );
  }
  const base = path.basename(repoPath);
  return operation(true, `${staged ? "Staged" : "Unstaged"} ${paths.length} file(s) in ${base}`);
}

export async function switchBranch(
  repoPath: string,
  rootPath: string,
  branch: string,
  create: boolean,
  fromBranch: string | null,
  signal?: AbortSignal,
): Promise<OperationOutput> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) return operation(false, rootCheck.message);
  const problem = validateBranchName(branch);
  if (problem) return operation(false, problem);
  if (fromBranch !== null) {
    const fromProblem = validateBranchName(fromBranch);
    if (fromProblem) return operation(false, `Invalid base branch: ${fromProblem}`);
  }
  const check = await runGit(repoPath, ["check-ref-format", "--branch", branch], { signal });
  if (check.code !== 0) return operation(false, `Invalid branch name: ${branch}`);

  let args: string[];
  if (create) {
    args = ["switch", "-c", branch, ...(fromBranch ? [fromBranch] : [])];
  } else {
    const localExists = await runGit(
      repoPath,
      ["rev-parse", "--verify", "-q", `refs/heads/${branch}`],
      { signal },
    );
    if (localExists.code === 0) {
      args = ["switch", branch];
    } else {
      const remoteExists = await runGit(
        repoPath,
        ["rev-parse", "--verify", "-q", `refs/remotes/${branch}`],
        { signal },
      );
      args = remoteExists.code === 0 ? ["switch", "--track", branch] : ["switch", branch];
    }
  }
  const run = await runGit(repoPath, args, { signal });
  if (run.code !== 0) {
    return operation(false, failureMessage(run.stderr, `git switch ${branch} failed`));
  }
  const base = path.basename(repoPath);
  return operation(
    true,
    create ? `Created and switched to ${branch} in ${base}` : `Switched to ${branch} in ${base}`,
    { branch },
  );
}

export async function commitInRepo(
  repoPath: string,
  rootPath: string,
  message: string,
  stageAll: boolean,
  stagePaths: readonly string[],
  signal?: AbortSignal,
): Promise<OperationOutput> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) return operation(false, rootCheck.message);
  const trimmed = message.trim();
  if (trimmed.length === 0) return operation(false, "Commit message is empty");
  const base = path.basename(repoPath);

  if (stageAll) {
    const add = await runGit(repoPath, ["add", "-A", "--", "."], { signal });
    if (add.code !== 0) return operation(false, failureMessage(add.stderr, "git add -A failed"));
  } else if (stagePaths.length > 0) {
    for (const candidate of stagePaths) {
      const problem = validateRepoRelativePath(candidate);
      if (problem) return operation(false, `Refusing to stage: ${problem}`);
    }
    const add = await withPathspecFile(stagePaths, (pathspecFile) =>
      runGit(repoPath, ["add", ...pathspecFromFileArgs(pathspecFile)], { signal }),
    );
    if (add.code !== 0) return operation(false, failureMessage(add.stderr, "git add failed"));
  }

  const stagedCheck = await runGit(repoPath, ["diff", "--cached", "--quiet"], { signal });
  if (stagedCheck.code === 0) {
    return operation(false, `Nothing staged to commit in ${base}`);
  }
  if (stagedCheck.code !== 1) {
    return operation(
      false,
      failureMessage(stagedCheck.stderr, "Could not inspect the index before committing"),
    );
  }

  const run = await runGit(repoPath, ["commit", "-m", trimmed], {
    signal,
    timeoutMs: 120_000,
  });
  if (run.code !== 0) {
    return operation(false, failureMessage(run.stderr || run.stdout, "git commit failed"));
  }
  const head = await runGit(repoPath, ["rev-parse", "HEAD"], { signal });
  const subject = trimmed.split("\n")[0]?.slice(0, 120) ?? "";
  return operation(true, `Committed in ${base}: ${subject}`, {
    sha: head.code === 0 ? head.stdout.trim() : null,
  });
}

// `git fetch` and `git pull` talk to the network, so they get far more time
// than the 20 s default that local reads use.
const NETWORK_TIMEOUT_MS = 180_000;

/**
 * Fast-forward one repository from its upstream. `--ff-only` never creates a
 * merge commit and never rewrites history: a diverged branch fails with git's
 * own message and the working tree stays as it was. `--no-rebase` overrides a
 * global `pull.rebase=true`, so every machine behaves the same way.
 */
export async function pullRepository(
  repoPath: string,
  rootPath: string,
  signal?: AbortSignal,
): Promise<OperationOutput> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) return operation(false, rootCheck.message);
  const base = path.basename(repoPath);

  const headRun = await runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"], { signal });
  if (headRun.code !== 0) {
    return operation(false, `${base} is on a detached HEAD: check out a branch before pulling`);
  }
  const branch = headRun.stdout.trim();

  const upstreamRun = await runGit(
    repoPath,
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    { signal },
  );
  if (upstreamRun.code !== 0) {
    return operation(
      false,
      `${branch} in ${base} has no upstream to pull from (none is set, or it was deleted on the remote)`,
      { branch },
    );
  }
  const upstream = upstreamRun.stdout.trim();

  const run = await runGit(repoPath, ["pull", "--ff-only", "--no-rebase"], {
    signal,
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (run.code !== 0) {
    // git's own text for this case is buried under fetch progress and hints.
    if (/Not possible to fast-forward/i.test(`${run.stderr}${run.stdout}`)) {
      return operation(
        false,
        `${branch} has diverged from ${upstream} in ${base}, so it cannot be fast-forwarded. Your branch was not changed.`,
        { branch },
      );
    }
    return operation(false, failureMessage(run.stderr || run.stdout, `git pull failed in ${base}`), {
      branch,
    });
  }
  const head = await runGit(repoPath, ["rev-parse", "HEAD"], { signal });
  const upToDate = /already up[ -]to[ -]date/i.test(`${run.stdout}\n${run.stderr}`);
  return operation(
    true,
    upToDate
      ? `${branch} in ${base} is already up to date with ${upstream}`
      : `Pulled ${upstream} into ${branch} in ${base}`,
    { sha: head.code === 0 ? head.stdout.trim() : null, branch },
  );
}

/**
 * Update the remote-tracking refs of one repository. No local branch and no
 * file changes: only the ahead/behind counts move. `--prune` also drops the
 * remote-tracking refs the remote has deleted, which is how a branch whose
 * upstream was removed shows as "upstream gone". The result says what the
 * fetch means for a pull, so the caller does not have to work it out.
 */
export async function fetchRepository(
  repoPath: string,
  rootPath: string,
  signal?: AbortSignal,
): Promise<OperationOutput> {
  const rootCheck = await checkRepoRoot(repoPath, rootPath, signal);
  if (!rootCheck.ok) return operation(false, rootCheck.message);
  const base = path.basename(repoPath);

  // With no remote configured, `git fetch` exits 0 and does nothing; that
  // would read as a successful fetch, so refuse it explicitly.
  const remotes = await runGit(repoPath, ["remote"], { signal });
  if (remotes.code === 0 && remotes.stdout.trim() === "") {
    return operation(false, `${base} has no remote configured, so there is nothing to fetch`);
  }

  const run = await runGit(repoPath, ["fetch", "--prune", "--quiet"], {
    signal,
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (run.code !== 0) {
    return operation(false, failureMessage(run.stderr || run.stdout, `git fetch failed in ${base}`));
  }

  // No upstream (or a detached HEAD): the counts do not exist, so say only that the fetch worked.
  const counts = await runGit(repoPath, ["rev-list", "--left-right", "--count", "HEAD...@{u}"], {
    signal,
  });
  if (counts.code !== 0) return operation(true, `Fetched ${base}`);
  const [ahead = 0, behind = 0] = counts.stdout.trim().split(/\s+/).map(Number);
  if (ahead > 0 && behind > 0) {
    return operation(true, `Fetched ${base}: diverged (↑${ahead} ↓${behind}), so a pull cannot fast-forward`);
  }
  if (behind > 0) {
    return operation(true, `Fetched ${base}: ${behind} incoming commit${behind === 1 ? "" : "s"}`);
  }
  return operation(true, `Fetched ${base}: nothing new on the remote`);
}
