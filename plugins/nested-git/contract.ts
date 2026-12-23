// Shared contracts for bb-plugin-nested-git.
//
// `hostContract` is the wire between the plugin server entry and the
// plugin's own `bb.host` entry, which runs on the Host Daemon next to the
// files. Git is executed there — never on the server machine. The server
// resolves an environment (or an explicit host + path) to a hostId and an
// absolute root path and passes both in the typed input; core never infers
// them for host RPC.
//
// The view schemas below are the server RPC outputs the frontend renders.

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const absolutePath = z.string().min(1).max(4096);
const repoRelativePath = z.string().min(1).max(4096);
const branchName = z.string().min(1).max(512);

export const discoveredRepoSchema = z
  .object({
    /** Absolute path of the repository working tree (or bare repo) on the host. */
    path: absolutePath,
    /** Path relative to the scanned root; "." for the root itself. */
    relativePath: z.string().max(4096),
    kind: z.enum(["worktree", "bare"]),
  })
  .strict();
export type DiscoveredRepo = z.infer<typeof discoveredRepoSchema>;

export const repoFileSchema = z
  .object({
    path: repoRelativePath,
    /** Porcelain XY code for the index column, null for untracked files. */
    indexStatus: z.string().nullable(),
    /** Porcelain XY code for the worktree column, null for untracked files. */
    worktreeStatus: z.string().nullable(),
    /** Pre-image path for renames/copies, null otherwise. */
    originalPath: z.string().nullable(),
    kind: z.enum(["tracked", "untracked", "conflicted"]),
  })
  .strict();
export type RepoFile = z.infer<typeof repoFileSchema>;

export const repoStatusSchema = z
  .object({
    branch: z.string().nullable(),
    upstream: z.string().nullable(),
    upstreamGone: z.boolean(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    detached: z.boolean(),
    unborn: z.boolean(),
    clean: z.boolean(),
    staged: z.number().int().nonnegative(),
    unstaged: z.number().int().nonnegative(),
    untracked: z.number().int().nonnegative(),
    conflicted: z.number().int().nonnegative(),
    insertions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    headSha: z.string().nullable(),
    headSubject: z.string().nullable(),
    files: z.array(repoFileSchema),
    filesTruncated: z.boolean(),
  })
  .strict();
export type RepoStatus = z.infer<typeof repoStatusSchema>;

const operationOutput = z
  .object({
    ok: z.boolean(),
    /** Human-readable result (git's own stderr tail on failure). */
    message: z.string(),
    sha: z.string().nullable(),
    branch: z.string().nullable(),
  })
  .strict();
export type OperationOutput = z.infer<typeof operationOutput>;

// ---------------------------------------------------------------------------
// Host daemon contract (server -> bb.host worker on the environment's host)
// ---------------------------------------------------------------------------

export const hostContract = defineRpcContract({
  discover: {
    input: z
      .object({
        rootPath: absolutePath,
        maxDepth: z.number().int().min(0).max(12),
        maxRepositories: z.number().int().min(1).max(500),
        excludeNames: z.array(z.string().min(1).max(128)).max(200),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        /** Failure reason when ok is false (root missing, not a directory…). */
        message: z.string().nullable(),
        rootPath: absolutePath,
        repositories: z.array(discoveredRepoSchema),
        truncated: z.boolean(),
        scannedDirs: z.number().int().nonnegative(),
        gitVersion: z.string().nullable(),
      })
      .strict(),
    experimental_retryable: true,
  },
  status: {
    input: z
      .object({
        rootPath: absolutePath,
        repositories: z.array(absolutePath).min(1).max(500),
      })
      .strict(),
    output: z
      .object({
        results: z
          .array(
            z
              .object({
                path: absolutePath,
                ok: z.boolean(),
                message: z.string().nullable(),
                status: repoStatusSchema.nullable(),
              })
              .strict(),
          )
          .max(500),
      })
      .strict(),
    experimental_retryable: true,
  },
  diff: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
        /** One repo-relative file, or null for the whole uncommitted diff. */
        filePath: repoRelativePath.nullable(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        message: z.string().nullable(),
        repoPath: absolutePath,
        files: z
          .array(
            z
              .object({
                path: repoRelativePath,
                status: z.string().max(64),
                patch: z.string(),
                binary: z.boolean(),
                truncated: z.boolean(),
              })
              .strict(),
          )
          .max(2000),
        totalFiles: z.number().int().nonnegative(),
        truncated: z.boolean(),
      })
      .strict(),
    experimental_retryable: true,
  },
  branches: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
        query: z.string().max(256).nullable(),
        limit: z.number().int().min(1).max(1000),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        message: z.string().nullable(),
        local: z
          .array(
            z
              .object({
                name: z.string(),
                current: z.boolean(),
                upstream: z.string().nullable(),
                headSha: z.string().nullable(),
              })
              .strict(),
          )
          .max(1000),
        remote: z
          .array(
            z
              .object({
                name: z.string(),
                /** Local name `git switch --track <name>` would create. */
                switchTarget: z.string().nullable(),
              })
              .strict(),
          )
          .max(1000),
        truncated: z.boolean(),
      })
      .strict(),
    experimental_retryable: true,
  },
  history: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
        limit: z.number().int().min(1).max(100),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        message: z.string().nullable(),
        commits: z
          .array(
            z
              .object({
                sha: z.string(),
                subject: z.string(),
                author: z.string(),
                date: z.string().nullable(),
              })
              .strict(),
          )
          .max(100),
      })
      .strict(),
    experimental_retryable: true,
  },
  stage: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
        // 1000 = 2x the 500-file status list (renames expand to both paths).
        paths: z.array(repoRelativePath).min(1).max(1000),
        staged: z.boolean(),
      })
      .strict(),
    output: operationOutput,
  },
  switchBranch: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
        branch: branchName,
        create: z.boolean(),
        fromBranch: branchName.nullable(),
      })
      .strict(),
    output: operationOutput,
  },
  commit: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
        message: z.string().trim().min(1).max(10_000),
        stageAll: z.boolean(),
        stagePaths: z.array(repoRelativePath).max(1000),
      })
      .strict(),
    output: operationOutput,
  },
  pull: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
      })
      .strict(),
    output: operationOutput,
  },
  fetch: {
    input: z
      .object({
        rootPath: absolutePath,
        repoPath: absolutePath,
      })
      .strict(),
    output: operationOutput,
  },
});

export type HostContract = typeof hostContract;

// ---------------------------------------------------------------------------
// Server RPC view schemas (frontend <-> server)
// ---------------------------------------------------------------------------

export const targetSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("environment"), environmentId: z.string().min(1) })
    .strict(),
  z
    .object({
      kind: z.literal("hostPath"),
      hostId: z.string().min(1),
      path: absolutePath,
    })
    .strict(),
]);
export type NestedGitTarget = z.infer<typeof targetSchema>;

export const overviewRepoSchema = z
  .object({
    path: absolutePath,
    relativePath: z.string(),
    kind: z.enum(["worktree", "bare"]),
    ok: z.boolean(),
    message: z.string().nullable(),
    status: repoStatusSchema.nullable(),
  })
  .strict();
export type OverviewRepo = z.infer<typeof overviewRepoSchema>;

export const overviewOutputSchema = z
  .object({
    hostId: z.string(),
    rootPath: absolutePath,
    label: z.string(),
    /** Root-level failure (not a directory, host unreachable handled as RPC error…). */
    message: z.string().nullable(),
    fetchedAt: z.string(),
    truncated: z.boolean(),
    scannedDirs: z.number().int().nonnegative(),
    gitVersion: z.string().nullable(),
    repositories: z.array(overviewRepoSchema),
    totals: z
      .object({
        repositories: z.number().int().nonnegative(),
        dirty: z.number().int().nonnegative(),
        clean: z.number().int().nonnegative(),
        inaccessible: z.number().int().nonnegative(),
        staged: z.number().int().nonnegative(),
        unstaged: z.number().int().nonnegative(),
        untracked: z.number().int().nonnegative(),
        conflicted: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type OverviewOutput = z.infer<typeof overviewOutputSchema>;

/** Stable cache/invalidation tag for one resolved target. */
export function targetTag(target: NestedGitTarget): string {
  return target.kind === "environment"
    ? `env:${target.environmentId}`
    : `host:${target.hostId}:${target.path}`;
}
