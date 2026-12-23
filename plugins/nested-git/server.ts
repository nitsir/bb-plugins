// bb-plugin-nested-git — server entry.
//
// Responsibilities: resolve a thread's environment (or an explicit
// host + path) to the Host Daemon that owns the files, then delegate all
// git work to this plugin's `bb.host` entry running on that daemon. The
// server itself never reads a workspace path from its own filesystem —
// a path argument here names a file on the invoking/target host.
//
// Surfaces: RPC for the thread tab + nav panel UI (app.tsx), the
// `bb nested-git` CLI, and agent tools for overview/diff/management.

import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  experimental_getRelativeHostPath,
  experimental_isHostPathWithin,
  experimental_joinHostPath,
  experimental_normalizeHostPath,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  hostContract,
  overviewOutputSchema,
  overviewRepoSchema,
  targetSchema,
  targetTag,
  type NestedGitTarget,
  type OperationOutput,
  type OverviewOutput,
} from "./contract";

export const rpcContract = defineRpcContract({
  overview: {
    input: z.object({ target: targetSchema }).strict(),
    output: overviewOutputSchema,
    tags: ({ target }) => [targetTag(target)],
  },
  repoDiff: {
    input: z
      .object({
        target: targetSchema,
        repoPath: z.string().min(1).max(4096),
        filePath: z.string().min(1).max(4096).nullable(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        message: z.string().nullable(),
        repoPath: z.string(),
        files: z.array(
          z
            .object({
              path: z.string(),
              status: z.string(),
              patch: z.string(),
              binary: z.boolean(),
              truncated: z.boolean(),
            })
            .strict(),
        ),
        totalFiles: z.number().int().nonnegative(),
        truncated: z.boolean(),
      })
      .strict(),
    tags: ({ target }) => [targetTag(target)],
  },
  repoBranches: {
    input: z
      .object({
        target: targetSchema,
        repoPath: z.string().min(1).max(4096),
        query: z.string().max(256).nullable(),
        limit: z.number().int().min(1).max(1000),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        message: z.string().nullable(),
        local: z.array(
          z
            .object({
              name: z.string(),
              current: z.boolean(),
              upstream: z.string().nullable(),
              headSha: z.string().nullable(),
            })
            .strict(),
        ),
        remote: z.array(
          z
            .object({ name: z.string(), switchTarget: z.string().nullable() })
            .strict(),
        ),
        truncated: z.boolean(),
      })
      .strict(),
    tags: ({ target }) => [targetTag(target)],
  },
  repoHistory: {
    input: z
      .object({
        target: targetSchema,
        repoPath: z.string().min(1).max(4096),
        limit: z.number().int().min(1).max(100),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        message: z.string().nullable(),
        commits: z.array(
          z
            .object({
              sha: z.string(),
              subject: z.string(),
              author: z.string(),
              date: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
    tags: ({ target }) => [targetTag(target)],
  },
  stageFiles: {
    input: z
      .object({
        target: targetSchema,
        repoPath: z.string().min(1).max(4096),
        // 1000 = 2x the 500-file status list: a staged rename expands to
        // both its paths when unstaged from the panel.
        paths: z.array(z.string().min(1).max(4096)).min(1).max(1000),
        staged: z.boolean(),
      })
      .strict(),
    output: z
      .object({ ok: z.boolean(), message: z.string(), sha: z.string().nullable(), branch: z.string().nullable() })
      .strict(),
  },
  switchBranch: {
    input: z
      .object({
        target: targetSchema,
        repoPath: z.string().min(1).max(4096),
        branch: z.string().min(1).max(512),
        create: z.boolean(),
        fromBranch: z.string().min(1).max(512).nullable(),
      })
      .strict(),
    output: z
      .object({ ok: z.boolean(), message: z.string(), sha: z.string().nullable(), branch: z.string().nullable() })
      .strict(),
  },
  commitRepo: {
    input: z
      .object({
        target: targetSchema,
        repoPath: z.string().min(1).max(4096),
        message: z.string().trim().min(1).max(10_000),
        stageAll: z.boolean(),
        stagePaths: z.array(z.string().min(1).max(4096)).max(1000),
      })
      .strict(),
    output: z
      .object({ ok: z.boolean(), message: z.string(), sha: z.string().nullable(), branch: z.string().nullable() })
      .strict(),
  },
  pullRepo: {
    input: z
      .object({
        target: targetSchema,
        repoPath: z.string().min(1).max(4096),
      })
      .strict(),
    output: z
      .object({ ok: z.boolean(), message: z.string(), sha: z.string().nullable(), branch: z.string().nullable() })
      .strict(),
  },
  fetchRepo: {
    input: z
      .object({
        target: targetSchema,
        background: z.boolean().optional(),
        repoPath: z.string().min(1).max(4096),
      })
      .strict(),
    output: z
      .object({ ok: z.boolean(), message: z.string(), sha: z.string().nullable(), branch: z.string().nullable() })
      .strict(),
  },
});

const CHANGED_CHANNEL = "nested-git-changed";
const CLI_TEXT_LIMIT = 900_000;

function isAbsoluteHostPath(candidate: string): boolean {
  return (
    candidate.startsWith("/") ||
    candidate.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(candidate)
  );
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    maxDepth: {
      type: "number",
      label: "Discovery max depth",
      description: "How deep below the root to look for `.git` entries (0 = root only).",
      experimental_schema: z.number().int().min(0).max(12),
      default: 5,
    },
    maxRepositories: {
      type: "number",
      label: "Max repositories",
      description: "Stop discovery after this many repositories (the result is flagged truncated).",
      experimental_schema: z.number().int().min(1).max(500),
      default: 100,
    },
    excludeDirs: {
      type: "string",
      label: "Excluded directory names",
      description: "Comma- or newline-separated basenames never descended into (e.g. node_modules).",
      experimental_multiline: true,
      default: "node_modules,.pnpm-store,.venv,venv,.cache,.turbo,.next,__pycache__,.DS_Store",
    },
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function discoveryOptions() {
    const values = await settings.get();
    const excludeNames = values.excludeDirs
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .slice(0, 200);
    return {
      maxDepth: values.maxDepth,
      maxRepositories: values.maxRepositories,
      excludeNames,
    };
  }

  async function resolveTarget(
    target: NestedGitTarget,
    signal?: AbortSignal,
  ): Promise<{ hostId: string; rootPath: string; label: string }> {
    if (target.kind === "environment") {
      const environment = await bb.sdk.environments.get({
        environmentId: target.environmentId,
        signal,
      });
      if (!environment.path) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Environment ${target.environmentId} has no workspace path yet`,
        });
      }
      return {
        hostId: environment.hostId,
        rootPath: environment.path,
        label: environment.name ?? environment.path,
      };
    }
    if (!isAbsoluteHostPath(target.path)) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message: `Path must be absolute on the target host: ${target.path}`,
      });
    }
    return { hostId: target.hostId, rootPath: target.path, label: target.path };
  }

  function assertRepoWithinRoot(rootPath: string, repoPath: string): void {
    const normalizedRoot = experimental_normalizeHostPath(rootPath) ?? rootPath;
    const normalizedRepo = experimental_normalizeHostPath(repoPath) ?? repoPath;
    const within = experimental_isHostPathWithin({
      rootPath: normalizedRoot,
      candidatePath: normalizedRepo,
    });
    if (!within && normalizedRepo !== normalizedRoot) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message: `Repository path is outside the workspace root: ${repoPath}`,
      });
    }
  }

  /** Join a user-supplied repo argument (relative to root, ".", or absolute) to an absolute host path. */
  function resolveRepoPath(rootPath: string, repoArg: string): string {
    const trimmed = repoArg.trim();
    if (trimmed.length === 0) {
      throw new PluginCliError("Repository path is empty", { code: "invalid_value" });
    }
    if (isAbsoluteHostPath(trimmed)) {
      return experimental_normalizeHostPath(trimmed) ?? trimmed;
    }
    const relative = trimmed === "." ? "." : trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
    if (relative === "." || relative === "") return rootPath;
    const joined = experimental_joinHostPath({ rootPath, relativePath: relative });
    if (joined === null) {
      throw new PluginCliError(`Repository path escapes the root: ${repoArg}`, {
        code: "invalid_value",
      });
    }
    return joined;
  }

  function relativeToRoot(rootPath: string, candidatePath: string): string {
    const relative = experimental_getRelativeHostPath({ rootPath, candidatePath });
    return relative === null || relative === "" ? candidatePath : relative;
  }

  type HostMethod = keyof typeof hostContract;
  type HostInput<M extends HostMethod> = z.input<(typeof hostContract)[M]["input"]>;
  type HostOutput<M extends HostMethod> = z.infer<(typeof hostContract)[M]["output"]>;

  async function callHost<M extends HostMethod>(
    method: M,
    input: HostInput<M>,
    hostId: string,
    signal?: AbortSignal,
    timeoutMs = 60_000,
  ): Promise<HostOutput<M>> {
    try {
      const call = host.call as unknown as <K extends HostMethod>(
        methodName: K,
        methodInput: HostInput<K>,
        options: { hostId: string; signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<HostOutput<K>>;
      return await call(method, input, { hostId, signal, timeoutMs });
    } catch (error) {
      if (error instanceof experimental_PluginRpcRefusal) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Git command could not run on the host daemon for host ${hostId} (is the machine connected?): ${detail}`,
      );
    }
  }

  async function loadOverview(
    target: NestedGitTarget,
    signal?: AbortSignal,
  ): Promise<OverviewOutput> {
    const { hostId, rootPath, label } = await resolveTarget(target, signal);
    const options = await discoveryOptions();
    const discovered = await callHost("discover", { rootPath, ...options }, hostId, signal);
    const base: OverviewOutput = {
      hostId,
      rootPath,
      label,
      message: null,
      fetchedAt: new Date().toISOString(),
      truncated: discovered.truncated,
      scannedDirs: discovered.scannedDirs,
      gitVersion: discovered.gitVersion,
      repositories: [],
      totals: {
        repositories: 0,
        dirty: 0,
        clean: 0,
        inaccessible: 0,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      },
    };
    if (!discovered.ok) {
      return { ...base, message: discovered.message ?? "Discovery failed on the host" };
    }
    if (discovered.repositories.length === 0) return base;

    const statusResult = await callHost(
      "status",
      { rootPath, repositories: discovered.repositories.map((repo) => repo.path) },
      hostId,
      signal,
    );
    const byPath = new Map(statusResult.results.map((result) => [result.path, result]));
    const repositories = discovered.repositories.map((repo) => {
      const result = byPath.get(repo.path);
      const status = result?.ok ? result.status : null;
      return overviewRepoSchema.parse({
        path: repo.path,
        relativePath: repo.relativePath,
        kind: repo.kind,
        ok: Boolean(result?.ok),
        message: result?.ok ? null : (result?.message ?? "git status did not return this repository"),
        status,
      });
    });
    const totals = base.totals;
    totals.repositories = repositories.length;
    for (const repo of repositories) {
      if (!repo.ok || !repo.status) {
        totals.inaccessible += 1;
      } else if (repo.status.clean) {
        totals.clean += 1;
      } else {
        totals.dirty += 1;
      }
      totals.staged += repo.status?.staged ?? 0;
      totals.unstaged += repo.status?.unstaged ?? 0;
      totals.untracked += repo.status?.untracked ?? 0;
      totals.conflicted += repo.status?.conflicted ?? 0;
    }
    return { ...base, repositories, totals };
  }

  async function resolveForRepo(
    target: NestedGitTarget,
    repoPath: string,
    signal?: AbortSignal,
  ): Promise<{ hostId: string; rootPath: string }> {
    const resolved = await resolveTarget(target, signal);
    assertRepoWithinRoot(resolved.rootPath, repoPath);
    return resolved;
  }

  async function mutate(
    target: NestedGitTarget,
    run: (hostId: string, rootPath: string, signal?: AbortSignal) => Promise<OperationOutput>,
    signal?: AbortSignal,
  ): Promise<OperationOutput> {
    const { hostId, rootPath } = await resolveTarget(target, signal);
    const result = await run(hostId, rootPath, signal);
    if (result.ok) {
      bb.rpc.experimental_invalidate([targetTag(target)]);
      bb.realtime.publish(CHANGED_CHANNEL, { target: targetTag(target) });
    }
    return result;
  }

  bb.rpc.register(rpcContract, {
    overview: async ({ target }, context) => loadOverview(target, context.experimental_signal),
    repoDiff: async ({ target, repoPath, filePath }, context) => {
      const { hostId, rootPath } = await resolveForRepo(target, repoPath, context.experimental_signal);
      return callHost("diff", { rootPath, repoPath, filePath }, hostId, context.experimental_signal);
    },
    repoBranches: async ({ target, repoPath, query, limit }, context) => {
      const { hostId, rootPath } = await resolveForRepo(target, repoPath, context.experimental_signal);
      return callHost(
        "branches",
        { rootPath, repoPath, query, limit },
        hostId,
        context.experimental_signal,
      );
    },
    repoHistory: async ({ target, repoPath, limit }, context) => {
      const { hostId, rootPath } = await resolveForRepo(target, repoPath, context.experimental_signal);
      return callHost("history", { rootPath, repoPath, limit }, hostId, context.experimental_signal);
    },
    stageFiles: async ({ target, repoPath, paths, staged }, context) => {
      await resolveForRepo(target, repoPath, context.experimental_signal);
      return mutate(
        target,
        (hostId, rootPath, signal) =>
          callHost("stage", { rootPath, repoPath, paths, staged }, hostId, signal, 120_000),
        context.experimental_signal,
      );
    },
    switchBranch: async ({ target, repoPath, branch, create, fromBranch }, context) => {
      await resolveForRepo(target, repoPath, context.experimental_signal);
      return mutate(
        target,
        (hostId, rootPath, signal) =>
          callHost(
            "switchBranch",
            { rootPath, repoPath, branch, create, fromBranch },
            hostId,
            signal,
            120_000,
          ),
        context.experimental_signal,
      );
    },
    commitRepo: async ({ target, repoPath, message, stageAll, stagePaths }, context) => {
      await resolveForRepo(target, repoPath, context.experimental_signal);
      return mutate(
        target,
        (hostId, rootPath, signal) =>
          callHost(
            "commit",
            { rootPath, repoPath, message, stageAll, stagePaths },
            hostId,
            signal,
            180_000,
          ),
        context.experimental_signal,
      );
    },
    // Above the host's 180 s git budget, so the host reports its own timeout first.
    pullRepo: async ({ target, repoPath }, context) => {
      await resolveForRepo(target, repoPath, context.experimental_signal);
      return mutate(
        target,
        (hostId, rootPath, signal) =>
          callHost("pull", { rootPath, repoPath }, hostId, signal, 200_000),
        context.experimental_signal,
      );
    },
    fetchRepo: async ({ target, repoPath, background }, context) => {
      const signal = context.experimental_signal;
      const { hostId, rootPath } = await resolveForRepo(target, repoPath, signal);
      if (background) {
        return callHost("fetch", { rootPath, repoPath }, hostId, signal, 200_000);
      }
      return mutate(
        target,
        (hostId, rootPath, signal) =>
          callHost("fetch", { rootPath, repoPath }, hostId, signal, 200_000),
        context.experimental_signal,
      );
    },
  });

  // -------------------------------------------------------------------------
  // CLI: `bb nested-git …`
  // -------------------------------------------------------------------------

  type CliTargetOptions = { environment?: string; host?: string; root?: string; json?: boolean };

  async function targetFromCli(
    options: CliTargetOptions,
    ctx: { threadId?: string; cwd?: string; signal?: AbortSignal },
  ): Promise<NestedGitTarget> {
    if (options.environment) return { kind: "environment", environmentId: options.environment };
    if (options.host || options.root) {
      if (!options.host || !options.root) {
        throw new PluginCliError("Pass both --host <hostId> and --root <absolute-path-on-that-host>", {
          code: "missing_argument",
          hint: "bb nested-git repos --host <hostId> --root /path/on/host",
        });
      }
      return { kind: "hostPath", hostId: options.host, path: options.root };
    }
    if (ctx.threadId) {
      const thread = await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal });
      if (thread.environmentId) {
        return { kind: "environment", environmentId: thread.environmentId };
      }
      throw new PluginCliError("This thread has no environment", {
        code: "no_environment",
        hint: "Pass --environment <envId> or --host <hostId> --root <path>.",
      });
    }
    if (ctx.cwd) {
      const config = (await bb.sdk.system.config({ signal: ctx.signal })) as {
        primaryHostId?: string | null;
      };
      if (config.primaryHostId) {
        return { kind: "hostPath", hostId: config.primaryHostId, path: ctx.cwd };
      }
    }
    throw new PluginCliError("No target: pass --environment <envId> or --host <hostId> --root <path>", {
      code: "missing_argument",
      hint: "Run inside a thread, or pass --environment / --host + --root.",
    });
  }

  async function repoFromCli(
    options: CliTargetOptions,
    repoArg: string,
    ctx: { threadId?: string; cwd?: string; signal?: AbortSignal },
  ): Promise<{ target: NestedGitTarget; rootPath: string; repoPath: string }> {
    const target = await targetFromCli(options, ctx);
    const { rootPath } = await resolveTarget(target, ctx.signal);
    const repoPath = resolveRepoPath(rootPath, repoArg);
    assertRepoWithinRoot(rootPath, repoPath);
    return { target, rootPath, repoPath };
  }

  function formatRepoLine(repo: OverviewOutput["repositories"][number]): string {
    const where = repo.relativePath === "." ? "." : repo.relativePath;
    if (!repo.ok || !repo.status) return `${where}  !  ${repo.message ?? "inaccessible"}`;
    const status = repo.status;
    const branch = status.branch ?? (status.detached ? "(detached)" : "(no branch)");
    const upstream =
      status.ahead > 0 || status.behind > 0
        ? ` ahead ${status.ahead}/behind ${status.behind}`
        : status.upstreamGone
          ? " upstream-gone"
          : "";
    const counts = status.clean
      ? "clean"
      : [
          status.staged ? `${status.staged} staged` : null,
          status.unstaged ? `${status.unstaged} unstaged` : null,
          status.untracked ? `${status.untracked} untracked` : null,
          status.conflicted ? `${status.conflicted} conflicted` : null,
        ]
          .filter((part): part is string => part !== null)
          .join(", ");
    const head = status.headSha ? ` ${status.headSha.slice(0, 8)}` : "";
    return `${where}  ${branch}${upstream}  ${counts}${head}`;
  }

  const targetOptionDefs = {
    environment: {
      type: "string",
      placeholder: "env_…",
      description:
        "Environment whose workspace is scanned. Defaults to the invoking thread's environment.",
    },
    host: {
      type: "string",
      placeholder: "host_…",
      description: "Host daemon id. Together with --root, runs git on that host.",
    },
    root: {
      type: "string",
      placeholder: "/absolute/path",
      description: "Absolute workspace root ON THE TARGET HOST (with --host).",
    },
    json: { type: "boolean", description: "Emit machine-readable JSON" },
  } as const;

  const repoPositional = {
    name: "repo",
    description: "Repository: path relative to the root ('.' for the root), or an absolute path on the host.",
    required: true,
  } as const;

  function reply(json: boolean | undefined, value: unknown, text: string) {
    return { exitCode: 0, stdout: json ? JSON.stringify(value) : text };
  }

  bb.cli.register(
    defineCli({
      name: "nested-git",
      summary: "Discover nested git repositories under a workspace and manage each one independently",
      description:
        "Recursively finds .git entries under the workspace root, shows per-repository status and grouped diffs, and runs branch/stage/commit operations for a single repository at a time — always on the Host Daemon that owns the files.",
      commands: {
        repos: cliCommand({
          summary: "List every nested repository with its status",
          description:
            "Discovers repositories under the target root and prints branch, ahead/behind and change counts per repository. Output is capped by the plugin's discovery settings.",
          options: {
            ...targetOptionDefs,
            "dirty-only": {
              type: "boolean",
              description: "Only show repositories with uncommitted changes (or inaccessible ones)",
            },
          },
          async run(input, ctx) {
            const target = await targetFromCli(input.options, ctx);
            const overview = await loadOverview(target, ctx.signal);
            const repos = input.options["dirty-only"]
              ? overview.repositories.filter(
                  (repo) => !repo.ok || !repo.status || !repo.status.clean,
                )
              : overview.repositories;
            const text = [
              `Root: ${overview.rootPath} (${overview.repositories.length} repositories${overview.truncated ? ", truncated by discovery limits" : ""})`,
              ...repos.map(formatRepoLine),
              overview.message ? `Note: ${overview.message}` : null,
            ]
              .filter((line): line is string => line !== null)
              .join("\n");
            return reply(
              input.options.json,
              { ...overview, repositories: repos },
              text,
            );
          },
        }),
        status: cliCommand({
          summary: "Show detailed status for one repository",
          options: { ...targetOptionDefs },
          positionals: [repoPositional],
          async run(input, ctx) {
            const { target, rootPath, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const { hostId } = await resolveTarget(target, ctx.signal);
            const result = await callHost("status", { rootPath, repositories: [repoPath] }, hostId, ctx.signal);
            const entry = result.results[0];
            if (!entry?.ok || !entry.status) {
              throw new PluginCliError(entry?.message ?? `No status for ${repoPath}`, {
                code: "status_failed",
                hint: "Run `bb nested-git repos` to list discovered repositories.",
              });
            }
            const status = entry.status;
            const lines = [
              formatRepoLine({ relativePath: relativeToRoot(rootPath, repoPath), ok: true, message: null, status, path: repoPath, kind: "worktree" }),
              status.headSubject ? `HEAD ${status.headSha?.slice(0, 8) ?? ""} ${status.headSubject}` : null,
              status.upstream ? `Upstream ${status.upstream}` : null,
              ...status.files.slice(0, 100).map(
                (file) =>
                  `  ${file.kind === "untracked" ? "??" : `${file.indexStatus ?? " "}${file.worktreeStatus ?? " "}`} ${file.originalPath ? `${file.originalPath} -> ${file.path}` : file.path}`,
              ),
              status.filesTruncated ? `  … (${status.files.length} shown, more changed files exist)` : null,
            ].filter((line): line is string => line !== null);
            return reply(input.options.json, { repoPath, ...status }, lines.join("\n"));
          },
        }),
        diff: cliCommand({
          summary: "Show the uncommitted diff of one repository, grouped by file",
          description:
            "Text output is capped at 900000 characters; pass --file <repo-relative-path> for one file.",
          options: {
            ...targetOptionDefs,
            file: {
              type: "string",
              placeholder: "src/app.ts",
              description: "Only this repo-relative file (default: the whole repository diff)",
            },
          },
          positionals: [repoPositional],
          async run(input, ctx) {
            const { target, rootPath, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const { hostId } = await resolveTarget(target, ctx.signal);
            const result = await callHost(
              "diff",
              { rootPath, repoPath, filePath: input.options.file ?? null },
              hostId,
              ctx.signal,
            );
            if (!result.ok) {
              throw new PluginCliError(result.message ?? "git diff failed", { code: "diff_failed" });
            }
            const body = result.files
              .map((file) => `=== ${file.path} (${file.status}${file.binary ? ", binary" : ""}) ===\n${file.patch}`)
              .join("\n");
            const capped =
              body.length > CLI_TEXT_LIMIT
                ? `${body.slice(0, CLI_TEXT_LIMIT)}\n… (diff truncated; pass --file for one file)`
                : body;
            const text = [
              `${repoPath}: ${result.totalFiles} file(s)${result.truncated ? ", truncated" : ""}`,
              capped || "(no changes)",
            ].join("\n");
            return reply(input.options.json, result, text);
          },
        }),
        branches: cliCommand({
          summary: "List local and remote branches of one repository",
          options: {
            ...targetOptionDefs,
            limit: {
              type: "integer",
              min: 1,
              max: 1000,
              default: 100,
              description: "Max branches per list",
            },
          },
          positionals: [repoPositional],
          async run(input, ctx) {
            const { target, rootPath, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const { hostId } = await resolveTarget(target, ctx.signal);
            const result = await callHost(
              "branches",
              { rootPath, repoPath, query: null, limit: input.options.limit },
              hostId,
              ctx.signal,
            );
            if (!result.ok) {
              throw new PluginCliError(result.message ?? "git branch failed", { code: "branches_failed" });
            }
            const text = [
              ...result.local.map(
                (branch) =>
                  `${branch.current ? "*" : " "} ${branch.name}${branch.upstream ? ` -> ${branch.upstream}` : ""}`,
              ),
              ...result.remote.map((branch) => `  ${branch.name} (remote)`),
              result.truncated ? "… (truncated by --limit)" : null,
            ]
              .filter((line): line is string => line !== null)
              .join("\n");
            return reply(input.options.json, result, text || "(no branches)");
          },
        }),
        history: cliCommand({
          summary: "Show recent commits of one repository",
          options: {
            ...targetOptionDefs,
            limit: {
              type: "integer",
              min: 1,
              max: 100,
              default: 10,
              description: "How many commits to show",
            },
          },
          positionals: [repoPositional],
          async run(input, ctx) {
            const { target, rootPath, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const { hostId } = await resolveTarget(target, ctx.signal);
            const result = await callHost(
              "history",
              { rootPath, repoPath, limit: input.options.limit },
              hostId,
              ctx.signal,
            );
            if (!result.ok) {
              throw new PluginCliError(result.message ?? "git log failed", { code: "history_failed" });
            }
            const text = result.commits
              .map((commit) => `${commit.sha.slice(0, 8)} ${commit.subject} (${commit.author}${commit.date ? `, ${commit.date.slice(0, 10)}` : ""})`)
              .join("\n");
            return reply(input.options.json, result, text || "(no commits yet)");
          },
        }),
        switch: cliCommand({
          summary: "Switch one repository to another branch (safe: git refuses dirty conflicts)",
          options: { ...targetOptionDefs },
          positionals: [
            repoPositional,
            { name: "branch", description: "Local branch, or a remote-tracking name like origin/main", required: true },
          ],
          async run(input, ctx) {
            const { target, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const result = await mutate(
              target,
              (hostId, rootPath, signal) =>
                callHost(
                  "switchBranch",
                  {
                    rootPath,
                    repoPath,
                    branch: input.positionals.branch as string,
                    create: false,
                    fromBranch: null,
                  },
                  hostId,
                  signal,
                  120_000,
                ),
              ctx.signal,
            );
            if (!result.ok) throw new PluginCliError(result.message, { code: "switch_failed" });
            return reply(input.options.json, result, result.message);
          },
        }),
        "branch create": cliCommand({
          summary: "Create a branch in one repository and switch to it",
          options: {
            ...targetOptionDefs,
            from: {
              type: "string",
              placeholder: "main",
              description: "Start point branch (default: current HEAD)",
            },
          },
          positionals: [
            repoPositional,
            { name: "name", description: "New branch name", required: true },
          ],
          async run(input, ctx) {
            const { target, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const result = await mutate(
              target,
              (hostId, rootPath, signal) =>
                callHost(
                  "switchBranch",
                  {
                    rootPath,
                    repoPath,
                    branch: input.positionals.name as string,
                    create: true,
                    fromBranch: input.options.from ?? null,
                  },
                  hostId,
                  signal,
                  120_000,
                ),
              ctx.signal,
            );
            if (!result.ok) throw new PluginCliError(result.message, { code: "branch_create_failed" });
            return reply(input.options.json, result, result.message);
          },
        }),
        stage: cliCommand({
          summary: "Stage files in one repository",
          options: { ...targetOptionDefs },
          positionals: [
            repoPositional,
            {
              name: "paths",
              description: "Repo-relative paths to stage (quote paths with spaces)",
              required: true,
              variadic: true,
            },
          ],
          async run(input, ctx) {
            const { target, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const paths = input.positionals.paths as string[];
            const result = await mutate(
              target,
              (hostId, rootPath, signal) =>
                callHost("stage", { rootPath, repoPath, paths, staged: true }, hostId, signal, 120_000),
              ctx.signal,
            );
            if (!result.ok) throw new PluginCliError(result.message, { code: "stage_failed" });
            return reply(input.options.json, result, result.message);
          },
        }),
        unstage: cliCommand({
          summary: "Unstage files in one repository (keeps worktree contents)",
          options: { ...targetOptionDefs },
          positionals: [
            repoPositional,
            {
              name: "paths",
              description: "Repo-relative paths to unstage",
              required: true,
              variadic: true,
            },
          ],
          async run(input, ctx) {
            const { target, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const paths = input.positionals.paths as string[];
            const result = await mutate(
              target,
              (hostId, rootPath, signal) =>
                callHost("stage", { rootPath, repoPath, paths, staged: false }, hostId, signal, 120_000),
              ctx.signal,
            );
            if (!result.ok) throw new PluginCliError(result.message, { code: "unstage_failed" });
            return reply(input.options.json, result, result.message);
          },
        }),
        commit: cliCommand({
          summary: "Commit staged (or newly staged) changes in one repository only",
          description:
            "By default commits only what is already staged plus --path files. --stage-all stages everything in that one repository first.",
          options: {
            ...targetOptionDefs,
            message: {
              type: "string",
              placeholder: '"Fix parser"',
              required: true,
              description: "Commit message",
            },
            "stage-all": {
              type: "boolean",
              description: "Run git add -A in this repository only before committing",
            },
            path: {
              type: "string",
              repeatable: true,
              split: ",",
              placeholder: "repo/relative/path",
              description: "Repo-relative path to stage before committing (repeatable, comma-separated)",
            },
          },
          positionals: [repoPositional],
          async run(input, ctx) {
            const { target, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const stagePaths = (input.options.path ?? []) as string[];
            const result = await mutate(
              target,
              (hostId, rootPath, signal) =>
                callHost(
                  "commit",
                  {
                    rootPath,
                    repoPath,
                    message: input.options.message as string,
                    stageAll: input.options["stage-all"],
                    stagePaths,
                  },
                  hostId,
                  signal,
                  180_000,
                ),
              ctx.signal,
            );
            if (!result.ok) throw new PluginCliError(result.message, { code: "commit_failed" });
            return reply(input.options.json, result, result.message);
          },
        }),
        pull: cliCommand({
          summary: "Fast-forward one repository from its upstream (never merges or rebases)",
          description:
            "Runs git pull --ff-only in that one repository. A branch that diverged from its upstream fails with git's message and nothing changes.",
          options: { ...targetOptionDefs },
          positionals: [repoPositional],
          async run(input, ctx) {
            const { target, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const result = await mutate(
              target,
              (hostId, rootPath, signal) =>
                callHost("pull", { rootPath, repoPath }, hostId, signal, 200_000),
              ctx.signal,
            );
            if (!result.ok) throw new PluginCliError(result.message, { code: "pull_failed" });
            return reply(input.options.json, result, result.message);
          },
        }),
        fetch: cliCommand({
          summary: "Fetch one repository's remotes: updates ahead/behind counts, touches no files or local branches",
          options: { ...targetOptionDefs },
          positionals: [repoPositional],
          async run(input, ctx) {
            const { target, repoPath } = await repoFromCli(
              input.options,
              input.positionals.repo as string,
              ctx,
            );
            const result = await mutate(
              target,
              (hostId, rootPath, signal) =>
                callHost("fetch", { rootPath, repoPath }, hostId, signal, 200_000),
              ctx.signal,
            );
            if (!result.ok) throw new PluginCliError(result.message, { code: "fetch_failed" });
            return reply(input.options.json, result, result.message);
          },
        }),
      },
    }),
  );

  // -------------------------------------------------------------------------
  // Agent tools
  // -------------------------------------------------------------------------

  const toolTargetParams = {
    environmentId: z.string().optional(),
    hostId: z.string().optional(),
    rootPath: z.string().optional(),
  };

  function targetFromToolParams(
    params: { environmentId?: string; hostId?: string; rootPath?: string },
    threadId: string | null,
  ): NestedGitTarget {
    if (params.environmentId) {
      return { kind: "environment", environmentId: params.environmentId };
    }
    if (params.hostId && params.rootPath) {
      return { kind: "hostPath", hostId: params.hostId, path: params.rootPath };
    }
    if (threadId) {
      // Resolved lazily in execute via the thread; marker replaced there.
      return { kind: "environment", environmentId: `thread:${threadId}` };
    }
    throw new Error(
      "No target: pass environmentId, or hostId + rootPath (absolute path on that host).",
    );
  }

  async function targetForTool(
    params: { environmentId?: string; hostId?: string; rootPath?: string },
    threadId: string | null,
    signal?: AbortSignal,
  ): Promise<NestedGitTarget> {
    if (params.environmentId || (params.hostId && params.rootPath)) {
      return targetFromToolParams(params, null);
    }
    if (threadId) {
      const thread = await bb.sdk.threads.get({ threadId, signal });
      if (thread.environmentId) {
        return { kind: "environment", environmentId: thread.environmentId };
      }
    }
    return targetFromToolParams(params, threadId);
  }

  bb.agents.registerTool({
    name: "nested_git_overview",
    description:
      "Discover nested git repositories under the workspace root (or an explicit host path) and report each one's branch, upstream, and staged/unstaged/untracked/conflicted counts. Use before diff/commit/branch actions so repo paths are discovered, never guessed. Ahead/behind counts are relative to the last fetch.",
    instructions:
      "Call nested_git_overview first to get exact repoPath values; never invent a nested repository path.",
    presentation: {
      label: { pending: "Discovering nested repositories", completed: "Listed nested repositories" },
    },
    parameters: z.object({ ...toolTargetParams, dirtyOnly: z.boolean().optional() }).strict(),
    async execute(params, context) {
      const target = await targetForTool(params, context.threadId, context.signal);
      const overview = await loadOverview(target, context.signal);
      const repos = params.dirtyOnly
        ? overview.repositories.filter((repo) => !repo.ok || !repo.status || !repo.status.clean)
        : overview.repositories;
      const lines = [
        `Root ${overview.rootPath} on host ${overview.hostId}: ${overview.repositories.length} repositories${overview.truncated ? " (truncated by discovery limits)" : ""}${overview.message ? `; note: ${overview.message}` : ""}`,
        ...repos.map((repo) => `${formatRepoLine(repo)}  [path: ${repo.path}]`),
      ];
      return lines.join("\n").slice(0, 32_000);
    },
  });

  bb.agents.registerTool({
    name: "nested_git_diff",
    description:
      "Show the uncommitted diff of one nested repository discovered by nested_git_overview, grouped by file. Pass filePath for a single repo-relative file.",
    presentation: {
      label: { pending: "Reading nested diff", completed: "Read nested diff" },
    },
    parameters: z
      .object({
        ...toolTargetParams,
        repoPath: z.string().min(1),
        filePath: z.string().min(1).optional(),
      })
      .strict(),
    async execute(params, context) {
      const target = await targetForTool(params, context.threadId, context.signal);
      const { hostId, rootPath } = await resolveForRepo(target, params.repoPath, context.signal);
      const result = await callHost(
        "diff",
        { rootPath, repoPath: params.repoPath, filePath: params.filePath ?? null },
        hostId,
        context.signal,
      );
      if (!result.ok) return `Diff failed: ${result.message ?? "unknown error"}`;
      const body = result.files
        .map((file) => `=== ${file.path} (${file.status}${file.binary ? ", binary" : ""}) ===\n${file.patch}`)
        .join("\n");
      const header = `${params.repoPath}: ${result.totalFiles} file(s)${result.truncated ? " (truncated)" : ""}`;
      return `${header}\n${body || "(no changes)"}`.slice(0, 32_000);
    },
  });

  bb.agents.registerTool({
    name: "nested_git_manage",
    description:
      "Manage one nested repository independently: switch or create a branch, stage/unstage paths, commit, pull (fast-forward from its upstream), or fetch (update remote-tracking refs and the ahead/behind counts). Actions: switch, create_branch, stage, unstage, commit, pull, fetch. Repository paths must come from nested_git_overview.",
    presentation: {
      label: { pending: "Managing nested repository", completed: "Managed nested repository" },
    },
    parameters: z
      .object({
        ...toolTargetParams,
        action: z.enum(["switch", "create_branch", "stage", "unstage", "commit", "pull", "fetch"]),
        repoPath: z.string().min(1),
        branch: z.string().min(1).optional(),
        fromBranch: z.string().min(1).optional(),
        paths: z.array(z.string().min(1)).optional(),
        stageAll: z.boolean().optional(),
        message: z.string().min(1).optional(),
      })
      .strict(),
    async execute(params, context) {
      const target = await targetForTool(params, context.threadId, context.signal);
      await resolveForRepo(target, params.repoPath, context.signal);
      const repoPath = params.repoPath;
      const signal = context.signal;
      switch (params.action) {
        case "switch": {
          const branch = params.branch;
          if (!branch) return "switch needs branch.";
          const result = await mutate(
            target,
            (h, rootPath, s) =>
              callHost(
                "switchBranch",
                { rootPath, repoPath, branch, create: false, fromBranch: null },
                h,
                s,
                120_000,
              ),
            signal,
          );
          return result.message;
        }
        case "create_branch": {
          const branch = params.branch;
          if (!branch) return "create_branch needs branch.";
          const result = await mutate(
            target,
            (h, rootPath, s) =>
              callHost(
                "switchBranch",
                {
                  rootPath,
                  repoPath,
                  branch,
                  create: true,
                  fromBranch: params.fromBranch ?? null,
                },
                h,
                s,
                120_000,
              ),
            signal,
          );
          return result.message;
        }
        case "stage":
        case "unstage": {
          const paths = params.paths;
          if (!paths || paths.length === 0) return `${params.action} needs paths.`;
          const result = await mutate(
            target,
            (h, rootPath, s) =>
              callHost(
                "stage",
                { rootPath, repoPath, paths, staged: params.action === "stage" },
                h,
                s,
                120_000,
              ),
            signal,
          );
          return result.message;
        }
        case "commit": {
          const message = params.message;
          if (!message) return "commit needs message.";
          const result = await mutate(
            target,
            (h, rootPath, s) =>
              callHost(
                "commit",
                {
                  rootPath,
                  repoPath,
                  message,
                  stageAll: params.stageAll ?? false,
                  stagePaths: params.paths ?? [],
                },
                h,
                s,
                180_000,
              ),
            signal,
          );
          return result.message;
        }
        case "pull": {
          const result = await mutate(
            target,
            (h, rootPath, s) => callHost("pull", { rootPath, repoPath }, h, s, 200_000),
            signal,
          );
          return result.message;
        }
        case "fetch": {
          const result = await mutate(
            target,
            (h, rootPath, s) => callHost("fetch", { rootPath, repoPath }, h, s, 200_000),
            signal,
          );
          return result.message;
        }
      }
    },
  });

  bb.agents.configure(() => ({
    tools: ["nested_git_overview", "nested_git_diff", "nested_git_manage"],
    skills: [],
  }));

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
