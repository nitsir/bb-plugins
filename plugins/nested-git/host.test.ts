import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import hostEntry from "./host";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  await exec("git", ["-C", cwd, ...args]);
}

let root: string;
let repo: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "nested-git-host-"));
  repo = path.join(root, "sub");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main", ".");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test");
  await writeFile(path.join(repo, "file.txt"), "hello\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "init");
  await writeFile(path.join(repo, "file.txt"), "hello\nworld\n");
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("host entry (contract-validated)", () => {
  it("discovers, reports status, and diffs over the host contract", async () => {
    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const discovered = await harness.experimental_call("discover", {
        rootPath: root,
        maxDepth: 3,
        maxRepositories: 10,
        excludeNames: ["node_modules"],
      });
      expect(discovered.ok).toBe(true);
      expect(discovered.repositories.map((entry) => entry.relativePath)).toEqual(["sub"]);

      const status = await harness.experimental_call("status", {
        rootPath: root,
        repositories: [repo],
      });
      expect(status.results[0]?.ok).toBe(true);
      expect(status.results[0]?.status).toMatchObject({ branch: "main", unstaged: 1, clean: false });

      const diff = await harness.experimental_call("diff", {
        rootPath: root,
        repoPath: repo,
        filePath: null,
      });
      expect(diff.ok).toBe(true);
      expect(diff.files[0]?.patch).toContain("+world");

      const committed = await harness.experimental_call("commit", {
        rootPath: root,
        repoPath: repo,
        message: "host contract commit",
        stageAll: true,
        stagePaths: [],
      });
      expect(committed.ok).toBe(true);
      expect(committed.sha).toBeTruthy();
    } finally {
      await harness.experimental_dispose();
    }
  }, 30_000);

  it("pull refuses a branch without an upstream over the host contract", async () => {
    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const pulled = await harness.experimental_call("pull", { rootPath: root, repoPath: repo });
      expect(pulled.ok).toBe(false);
      expect(pulled.message).toContain("no upstream");
    } finally {
      await harness.experimental_dispose();
    }
  }, 30_000);

  it("fetch reports a repository without a remote over the host contract", async () => {
    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const fetched = await harness.experimental_call("fetch", { rootPath: root, repoPath: repo });
      expect(fetched.ok).toBe(false);
      expect(fetched.message).toMatch(/remote/i);
    } finally {
      await harness.experimental_dispose();
    }
  }, 30_000);
});
