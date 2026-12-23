import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterAll, describe, expect, it } from "vitest";
import plugin from "./server";
import type { RepoStatus } from "./contract";

function makeStatus(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    branch: "main",
    upstream: "origin/main",
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    detached: false,
    unborn: false,
    clean: true,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    insertions: 0,
    deletions: 0,
    headSha: "abc1234",
    headSubject: "init",
    files: [],
    filesTruncated: false,
    ...overrides,
  };
}

const ROOT = "/ws/root";
const calls: { method: string; input: unknown; hostId: string }[] = [];

function fakeHostRpc({ method, input, hostId }: { method: string; input: unknown; hostId: string }) {
  calls.push({ method, input, hostId });
  switch (method) {
    case "discover":
      return {
        ok: true,
        message: null,
        rootPath: ROOT,
        repositories: [
          { path: ROOT, relativePath: ".", kind: "worktree" },
          { path: `${ROOT}/packages/inner`, relativePath: "packages/inner", kind: "worktree" },
        ],
        truncated: false,
        scannedDirs: 12,
        gitVersion: "git version 2.50.0",
      };
    case "status":
      return {
        results: [
          { path: ROOT, ok: true, message: null, status: makeStatus() },
          {
            path: `${ROOT}/packages/inner`,
            ok: true,
            message: null,
            status: makeStatus({
              branch: "feature-x",
              clean: false,
              unstaged: 2,
              untracked: 1,
              insertions: 5,
              deletions: 1,
            }),
          },
        ],
      };
    case "diff":
      return {
        ok: true,
        message: null,
        repoPath: `${ROOT}/packages/inner`,
        files: [
          {
            path: "inner.txt",
            status: "modified",
            patch: "diff --git a/inner.txt b/inner.txt\n+changed\n",
            binary: false,
            truncated: false,
          },
        ],
        totalFiles: 1,
        truncated: false,
      };
    case "branches":
      return {
        ok: true,
        message: null,
        local: [{ name: "main", current: true, upstream: null, headSha: "abc1234" }],
        remote: [],
        truncated: false,
      };
    case "history":
      return {
        ok: true,
        message: null,
        commits: [{ sha: "abc1234", subject: "init", author: "Test", date: "2026-01-01T00:00:00Z" }],
      };
    case "commit":
      return { ok: true, message: "Committed in inner: via test", sha: "def5678", branch: null };
    case "pull":
      return { ok: true, message: "Pulled origin/feature-x into feature-x in inner", sha: "fed9876", branch: "feature-x" };
    case "fetch":
      return { ok: true, message: "Fetched inner: 1 incoming commit", sha: null, branch: null };
    case "stage":
    case "switchBranch":
      return { ok: true, message: "done", sha: null, branch: "feature-x" };
    default:
      throw new Error(`unexpected host method ${method}`);
  }
}

const { bb, harness } = createFakePluginHost({
  pluginId: "nested-git",
  settings: { maxDepth: 5, maxRepositories: 100, excludeDirs: "node_modules" },
  sdk: {
    environments: {
      get: async () =>
        ({
          id: "env_1",
          hostId: "host_1",
          path: ROOT,
          name: "Fixture workspace",
          status: "ready",
        }) as never,
    },
  },
  experimental_callHostRpc: fakeHostRpc,
});

await plugin(bb);

afterAll(async () => {
  await harness.lifecycle.dispose();
});

const envTarget = { target: { kind: "environment", environmentId: "env_1" } } as const;

describe("overview RPC", () => {
  it("resolves the environment to its host and merges per-repo status", async () => {
    calls.length = 0;
    const result = (await harness.behavior.callRpc("overview", envTarget)) as {
      hostId: string;
      repositories: { relativePath: string; status: { branch: string } | null }[];
      totals: { dirty: number; clean: number };
    };
    expect(result.hostId).toBe("host_1");
    expect(result.repositories.map((repo) => repo.relativePath)).toEqual([".", "packages/inner"]);
    expect(result.repositories[1]?.status?.branch).toBe("feature-x");
    expect(result.totals).toMatchObject({ dirty: 1, clean: 1, repositories: 2 });
    // Discovery and status both ran on the environment's host daemon.
    expect(calls.map((call) => call.method)).toEqual(["discover", "status"]);
    expect(calls.every((call) => call.hostId === "host_1")).toBe(true);
    expect((calls[0]?.input as { rootPath: string }).rootPath).toBe(ROOT);
  });

  it("routes an explicit hostPath target to that host", async () => {
    calls.length = 0;
    await harness.behavior.callRpc("overview", {
      target: { kind: "hostPath", hostId: "host_9", path: "/elsewhere" },
    });
    expect(calls[0]?.hostId).toBe("host_9");
  });

  it("refuses a repository path outside the root", async () => {
    await expect(
      harness.behavior.callRpc("repoDiff", {
        ...envTarget,
        repoPath: "/etc/passwd",
        filePath: null,
      }),
    ).rejects.toThrow(/outside the workspace root/);
  });

  it("accepts a 502-path unstage request (251 renames expanded to both paths)", async () => {
    calls.length = 0;
    const paths = Array.from({ length: 251 }, (_, i) => [`new${i}.txt`, `old${i}.txt`]).flat();
    const result = (await harness.behavior.callRpc("stageFiles", {
      ...envTarget,
      repoPath: `${ROOT}/packages/inner`,
      paths,
      staged: false,
    })) as { ok: boolean };
    expect(result.ok).toBe(true);
    const stageCall = calls.find((call) => call.method === "stage");
    expect((stageCall?.input as { paths: string[] }).paths).toHaveLength(502);
  });

  it("diffs one repository through the host", async () => {
    const result = (await harness.behavior.callRpc("repoDiff", {
      ...envTarget,
      repoPath: `${ROOT}/packages/inner`,
      filePath: null,
    })) as { ok: boolean; files: { path: string }[] };
    expect(result.ok).toBe(true);
    expect(result.files[0]?.path).toBe("inner.txt");
  });
});

describe("pull", () => {
  it("pulls one repository through the environment's host daemon", async () => {
    calls.length = 0;
    const result = (await harness.behavior.callRpc("pullRepo", {
      ...envTarget,
      repoPath: `${ROOT}/packages/inner`,
    })) as { ok: boolean; message: string };
    expect(result.ok).toBe(true);
    expect(result.message).toContain("Pulled origin/feature-x");
    const pullCall = calls.find((call) => call.method === "pull");
    expect(pullCall?.hostId).toBe("host_1");
    expect(pullCall?.input).toEqual({ rootPath: ROOT, repoPath: `${ROOT}/packages/inner` });
  });

  it("refuses a repository outside the root before reaching the host", async () => {
    calls.length = 0;
    await expect(
      harness.behavior.callRpc("pullRepo", { ...envTarget, repoPath: "/etc" }),
    ).rejects.toThrow(/outside the workspace root/);
    expect(calls.some((call) => call.method === "pull")).toBe(false);
  });

  it("pulls by relative path from the CLI", async () => {
    const run = await harness.behavior.runCli(["pull", "packages/inner", "--environment", "env_1"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("Pulled origin/feature-x");
  });

  it("nested_git_manage with action pull runs the same host operation", async () => {
    calls.length = 0;
    const result = await harness.behavior.callAgentTool("nested_git_manage", {
      environmentId: "env_1",
      action: "pull",
      repoPath: `${ROOT}/packages/inner`,
    });
    const text = typeof result === "string" ? result : JSON.stringify(result);
    expect(text).toContain("Pulled origin/feature-x");
    expect(calls.map((call) => call.method)).toEqual(["pull"]);
  });
});

describe("fetch", () => {
  it("fetches one repository through the environment's host daemon", async () => {
    calls.length = 0;
    const result = (await harness.behavior.callRpc("fetchRepo", {
      ...envTarget,
      repoPath: `${ROOT}/packages/inner`,
    })) as { ok: boolean; message: string };
    expect(result.ok).toBe(true);
    expect(result.message).toContain("1 incoming commit");
    expect(calls.map((call) => call.method)).toEqual(["fetch"]);
    expect(calls[0]).toMatchObject({
      hostId: "host_1",
      input: { rootPath: ROOT, repoPath: `${ROOT}/packages/inner` },
    });
  });

  it("fetches by relative path from the CLI", async () => {
    const run = await harness.behavior.runCli(["fetch", "packages/inner", "--environment", "env_1"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("1 incoming commit");
  });

  it("nested_git_manage with action fetch runs the same host operation", async () => {
    calls.length = 0;
    const result = await harness.behavior.callAgentTool("nested_git_manage", {
      environmentId: "env_1",
      action: "fetch",
      repoPath: `${ROOT}/packages/inner`,
    });
    const text = typeof result === "string" ? result : JSON.stringify(result);
    expect(text).toContain("1 incoming commit");
    expect(calls.map((call) => call.method)).toEqual(["fetch"]);
  });
});

describe("CLI", () => {
  it("lists repositories for an environment", async () => {
    const run = await harness.behavior.runCli(["repos", "--environment", "env_1"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("packages/inner");
    expect(run.stdout).toContain("feature-x");
  });

  it("emits JSON with --json", async () => {
    const run = await harness.behavior.runCli(["repos", "--environment", "env_1", "--json"]);
    expect(run.exitCode).toBe(0);
    const parsed = JSON.parse(run.stdout ?? "{}") as { repositories: unknown[] };
    expect(parsed.repositories).toHaveLength(2);
  });

  it("commits one repository by relative path", async () => {
    const run = await harness.behavior.runCli([
      "commit",
      "packages/inner",
      "--environment",
      "env_1",
      "--message",
      "via cli",
      "--path",
      "inner.txt",
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("Committed in inner");
  });
});

describe("agent tools", () => {
  it("nested_git_overview reports discovered repos", async () => {
    const result = await harness.behavior.callAgentTool("nested_git_overview", {
      environmentId: "env_1",
    });
    const text = typeof result === "string" ? result : JSON.stringify(result);
    expect(text).toContain("packages/inner");
    expect(text).toContain(`${ROOT}/packages/inner`);
  });
});
