import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_EXCLUDE_NAMES,
  branchesForRepo,
  commitInRepo,
  diffForRepo,
  discoverRepositories,
  fetchRepository,
  historyForRepo,
  parseBranchHeader,
  parsePorcelainStatus,
  parseShortstat,
  pullRepository,
  runGit,
  splitUnifiedDiff,
  stagePaths,
  statusForRepositories,
  switchBranch,
  validateBranchName,
  validateRepoRelativePath,
} from "./git-host-core";

async function git(cwd: string, ...args: string[]) {
  const run = await runGit(cwd, args);
  if (run.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${run.stderr}`);
  return run.stdout;
}

async function initRepo(dir: string, branch = "main") {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", branch, ".");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
}

async function commitAll(dir: string, message: string) {
  await git(dir, "add", "-A");
  await git(dir, "commit", "-qm", message);
}

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

describe("parseBranchHeader", () => {
  it("parses branch, upstream, ahead and behind", () => {
    expect(parseBranchHeader("## main...origin/main [ahead 2, behind 1]")).toMatchObject({
      branch: "main",
      upstream: "origin/main",
      ahead: 2,
      behind: 1,
    });
  });
  it("parses a gone upstream", () => {
    expect(parseBranchHeader("## feat...origin/feat [gone]")).toMatchObject({
      branch: "feat",
      upstreamGone: true,
    });
  });
  it("parses unborn and detached headers", () => {
    expect(parseBranchHeader("## No commits yet on dev")).toMatchObject({ branch: "dev", unborn: true });
    expect(parseBranchHeader("## HEAD (no branch)")).toMatchObject({ branch: null, detached: true });
  });
});

describe("parsePorcelainStatus", () => {
  it("classifies staged, unstaged, untracked, conflicted and renames", () => {
    const raw = [
      "## main...origin/main [ahead 1]",
      "M  staged.txt",
      " M unstaged.txt",
      "MM both.txt",
      "?? fresh.txt",
      "UU clash.txt",
      "R  renamed-new.txt",
      "renamed-old.txt",
      "",
    ].join("\0");
    const { header, files } = parsePorcelainStatus(raw);
    expect(header.branch).toBe("main");
    expect(files).toHaveLength(6);
    expect(files[0]).toMatchObject({ path: "staged.txt", indexStatus: "M", worktreeStatus: " ", kind: "tracked" });
    expect(files[3]).toMatchObject({ path: "fresh.txt", kind: "untracked", indexStatus: null });
    expect(files[4]).toMatchObject({ path: "clash.txt", kind: "conflicted" });
    expect(files[5]).toMatchObject({ path: "renamed-new.txt", originalPath: "renamed-old.txt" });
  });
  it("counts every file even when the list is capped", () => {
    const raw = ["## main", " M a.txt", " M b.txt", " M c.txt", "?? d.txt", ""].join("\0");
    const { files, filesTruncated, counts } = parsePorcelainStatus(raw, 2);
    expect(files).toHaveLength(2);
    expect(filesTruncated).toBe(true);
    expect(counts).toEqual({ staged: 0, unstaged: 3, untracked: 1, conflicted: 0 });
  });
});

describe("splitUnifiedDiff and parseShortstat", () => {
  it("splits a multi-file diff and finds deleted-file paths", () => {
    const diff = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0 @@",
      "-bye",
      "",
    ].join("\n");
    const parts = splitUnifiedDiff(diff);
    expect(parts.map((part) => part.path)).toEqual(["a.txt", "gone.txt"]);
    expect(parts[0]?.patch).toContain("+new");
  });
  it("parses shortstat counts", () => {
    expect(parseShortstat(" 3 files changed, 10 insertions(+), 2 deletions(-)")).toEqual({
      insertions: 10,
      deletions: 2,
    });
    expect(parseShortstat("")).toEqual({ insertions: 0, deletions: 0 });
  });
});

describe("validation helpers", () => {
  it("rejects escaping and absolute repo paths", () => {
    expect(validateRepoRelativePath("../secret")).not.toBeNull();
    expect(validateRepoRelativePath("/etc/passwd")).not.toBeNull();
    expect(validateRepoRelativePath("-rf")).not.toBeNull();
    expect(validateRepoRelativePath("src/app.ts")).toBeNull();
  });
  it("rejects invalid branch names", () => {
    expect(validateBranchName("bad..name")).not.toBeNull();
    expect(validateBranchName("-leading-dash")).not.toBeNull();
    expect(validateBranchName("feat/ok-name_1")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Real fixture: root repo with a nested repo, a deep repo, a bare repo,
// excluded node_modules, and a plain directory.
// ---------------------------------------------------------------------------

let fixtureRoot: string;
let rootRepo: string;
let innerRepo: string;
let deepRepo: string;
let bareRepo: string;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(path.join(tmpdir(), "nested-git-test-"));
  rootRepo = path.join(fixtureRoot, "rootrepo");
  innerRepo = path.join(rootRepo, "packages", "inner");
  deepRepo = path.join(fixtureRoot, "libs", "deep");
  bareRepo = path.join(fixtureRoot, "bare.git");

  await initRepo(rootRepo);
  await writeFile(path.join(rootRepo, "a.txt"), "one\n");
  await commitAll(rootRepo, "root init");

  await initRepo(innerRepo);
  await writeFile(path.join(innerRepo, "inner.txt"), "inner\n");
  await commitAll(innerRepo, "inner init");

  await initRepo(deepRepo);
  await writeFile(path.join(deepRepo, "deep.txt"), "deep\n");
  await commitAll(deepRepo, "deep init");

  await git(fixtureRoot, "init", "-q", "-b", "main", "--bare", bareRepo);

  // Excluded noise: a fake `.git` inside node_modules must be ignored.
  await mkdir(path.join(rootRepo, "node_modules", "fake", ".git"), { recursive: true });
  await mkdir(path.join(fixtureRoot, "plain"), { recursive: true });
  await writeFile(path.join(fixtureRoot, "plain", "note.txt"), "not a repo\n");

  // Dirty state: root has an unstaged modification + an untracked file;
  // inner has one staged modification + one untracked file.
  await writeFile(path.join(rootRepo, "a.txt"), "one\ntwo\n");
  await writeFile(path.join(rootRepo, "new-root.txt"), "fresh\n");
  await writeFile(path.join(innerRepo, "inner.txt"), "inner\nchanged\n");
  await git(innerRepo, "add", "inner.txt");
  await writeFile(path.join(innerRepo, "inner-new.txt"), "brand new\n");
}, 60_000);

afterAll(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

describe("discoverRepositories", () => {
  it("finds root, nested, deep and bare repos but skips excluded dirs", async () => {
    const result = await discoverRepositories(fixtureRoot, {
      maxDepth: 5,
      maxRepositories: 100,
      excludeNames: DEFAULT_EXCLUDE_NAMES,
    });
    expect(result.ok).toBe(true);
    const relatives = result.repositories.map((repo) => repo.relativePath);
    expect(relatives).toContain("rootrepo");
    expect(relatives).toContain(path.join("rootrepo", "packages", "inner"));
    expect(relatives).toContain(path.join("libs", "deep"));
    expect(result.repositories.find((repo) => repo.relativePath === "bare.git")?.kind).toBe("bare");
    expect(relatives.some((rel) => rel.includes("node_modules"))).toBe(false);
  }, 30_000);

  it("respects maxDepth and reports truncation by repository count", async () => {
    const shallow = await discoverRepositories(fixtureRoot, {
      maxDepth: 1,
      maxRepositories: 100,
      excludeNames: DEFAULT_EXCLUDE_NAMES,
    });
    const shallowRelatives = shallow.repositories.map((repo) => repo.relativePath);
    expect(shallowRelatives).toContain("rootrepo");
    expect(shallowRelatives).not.toContain(path.join("rootrepo", "packages", "inner"));

    const capped = await discoverRepositories(fixtureRoot, {
      maxDepth: 5,
      maxRepositories: 2,
      excludeNames: DEFAULT_EXCLUDE_NAMES,
    });
    expect(capped.repositories).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  }, 30_000);

  it("returns ok=false for a missing root", async () => {
    const result = await discoverRepositories(path.join(fixtureRoot, "does-not-exist"), {
      maxDepth: 3,
      maxRepositories: 10,
      excludeNames: [],
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("does not exist");
  });
});

describe("status, diff, branches, history", () => {
  it("reports per-repo counts independently", async () => {
    const [root, inner, deep, bare] = await statusForRepositories(fixtureRoot, [
      rootRepo,
      innerRepo,
      deepRepo,
      bareRepo,
    ]);
    expect(root?.ok && root.status).toMatchObject({
      branch: "main",
      unstaged: 1,
      staged: 0,
      clean: false,
    });
    expect(root?.status?.untracked).toBeGreaterThanOrEqual(1); // new-root.txt (+ embedded inner/ as untracked dir)
    expect(inner?.status).toMatchObject({ branch: "main", staged: 1, untracked: 1, unstaged: 0 });
    expect(inner?.status?.headSubject).toBe("inner init");
    expect(deep?.status).toMatchObject({ clean: true, branch: "main" });
    expect(bare?.ok).toBe(true);
    expect(bare?.status?.branch).toBeNull();
  }, 30_000);

  it("groups the diff by file and includes untracked patches", async () => {
    const inner = await diffForRepo(innerRepo, fixtureRoot, null);
    expect(inner.ok).toBe(true);
    const paths = inner.files.map((file) => file.path);
    expect(paths).toContain("inner.txt");
    expect(paths).toContain("inner-new.txt");
    expect(inner.files.find((file) => file.path === "inner-new.txt")?.status).toBe("untracked");
    expect(inner.files.find((file) => file.path === "inner.txt")?.patch).toContain("+changed");

    const single = await diffForRepo(innerRepo, fixtureRoot, "inner-new.txt");
    expect(single.files).toHaveLength(1);
    expect(single.files[0]?.patch).toContain("+brand new");

    const missing = await diffForRepo(innerRepo, fixtureRoot, "not-changed.txt");
    expect(missing.ok).toBe(false);
  }, 30_000);

  it("lists branches and history for one repo", async () => {
    const branches = await branchesForRepo(innerRepo, fixtureRoot, null, 50);
    expect(branches.ok).toBe(true);
    expect(branches.local.find((branch) => branch.name === "main")?.current).toBe(true);
    const history = await historyForRepo(innerRepo, fixtureRoot, 5);
    expect(history.commits[0]?.subject).toBe("inner init");
  }, 30_000);
});

describe("mutations stay inside their repository", () => {
  it("creates and switches a branch only in the inner repo", async () => {
    const created = await switchBranch(innerRepo, fixtureRoot, "feature-x", true, null);
    expect(created.ok).toBe(true);
    const rootStatus = await statusForRepositories(fixtureRoot, [rootRepo]);
    expect(rootStatus[0]?.status?.branch).toBe("main");
    const innerStatus = await statusForRepositories(fixtureRoot, [innerRepo]);
    expect(innerStatus[0]?.status?.branch).toBe("feature-x");
  }, 30_000);

  it("refuses invalid branch names and escaping stage paths", async () => {
    expect((await switchBranch(innerRepo, fixtureRoot, "bad..name", false, null)).ok).toBe(false);
    expect((await stagePaths(innerRepo, fixtureRoot, ["../escape.txt"], true)).ok).toBe(false);
    expect((await commitInRepo(innerRepo, fixtureRoot, "x", false, ["../escape.txt"])).ok).toBe(false);
  }, 30_000);

  it("commits staged paths only in the inner repo", async () => {
    const result = await commitInRepo(innerRepo, fixtureRoot, "inner: commit new file", false, [
      "inner-new.txt",
    ]);
    expect(result.ok).toBe(true);
    expect(result.sha).toBeTruthy();
    const innerStatus = await statusForRepositories(fixtureRoot, [innerRepo]);
    expect(innerStatus[0]?.status).toMatchObject({ clean: true, branch: "feature-x" });
    const rootLog = await git(rootRepo, "log", "--oneline", "-n", "3");
    expect(rootLog).toContain("root init");
    expect(rootLog).not.toContain("inner: commit new file");
  }, 30_000);

  it("stages and unstages paths", async () => {
    await writeFile(path.join(deepRepo, "deep.txt"), "deep\nchanged\n");
    expect((await stagePaths(deepRepo, fixtureRoot, ["deep.txt"], true)).ok).toBe(true);
    let status = await statusForRepositories(fixtureRoot, [deepRepo]);
    expect(status[0]?.status?.staged).toBe(1);
    expect((await stagePaths(deepRepo, fixtureRoot, ["deep.txt"], false)).ok).toBe(true);
    status = await statusForRepositories(fixtureRoot, [deepRepo]);
    expect(status[0]?.status).toMatchObject({ staged: 0, unstaged: 1 });
  }, 30_000);

  it("refuses a plain subdirectory of a repository instead of operating on the parent", async () => {
    const subdir = path.join(rootRepo, "packages"); // inside rootRepo, not a repo root itself
    const switched = await switchBranch(subdir, fixtureRoot, "evil-branch", true, null);
    expect(switched.ok).toBe(false);
    expect(switched.message).toContain("repository at");
    const committed = await commitInRepo(subdir, fixtureRoot, "evil commit", true, []);
    expect(committed.ok).toBe(false);
    const staged = await stagePaths(subdir, fixtureRoot, ["a.txt"], true);
    expect(staged.ok).toBe(false);
    const status = await statusForRepositories(fixtureRoot, [subdir]);
    expect(status[0]?.ok).toBe(false);

    // The parent repository is untouched: still on main, no new commit.
    expect((await git(rootRepo, "branch", "--show-current")).trim()).toBe("main");
    expect(await git(rootRepo, "log", "--oneline")).not.toContain("evil commit");
    expect(await git(rootRepo, "branch", "--list", "evil-branch")).not.toContain("evil-branch");
  }, 30_000);

  it("refuses a symlink escaping the workspace instead of operating on the external repo", async () => {
    const externalRoot = await mkdtemp(path.join(tmpdir(), "nested-git-external-"));
    try {
      const externalRepo = path.join(externalRoot, "external");
      await initRepo(externalRepo);
      await writeFile(path.join(externalRepo, "ext.txt"), "external\n");
      await commitAll(externalRepo, "external init");
      const linkPath = path.join(fixtureRoot, "link-out");
      await symlink(externalRepo, linkPath, "dir");

      const switched = await switchBranch(linkPath, fixtureRoot, "evil-branch", true, null);
      expect(switched.ok).toBe(false);
      expect(switched.message).toContain("outside the workspace root");
      const committed = await commitInRepo(linkPath, fixtureRoot, "evil commit", true, []);
      expect(committed.ok).toBe(false);

      expect((await git(externalRepo, "branch", "--show-current")).trim()).toBe("main");
      expect(await git(externalRepo, "log", "--oneline")).not.toContain("evil commit");
    } finally {
      await rm(externalRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("commits only the current index by default: an unstaged hunk of a partially staged file stays in the worktree", async () => {
    const partialRepo = path.join(fixtureRoot, "partial");
    await initRepo(partialRepo);
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`);
    const targetPath = path.join(partialRepo, "f.txt");
    await writeFile(targetPath, `${lines.join("\n")}\n`);
    await commitAll(partialRepo, "partial init");

    // Hunk 1 (line 2) staged; hunk 2 (line 18) edited afterwards and left
    // unstaged — the MM state `git add -p` produces.
    lines[1] = "line2 staged";
    await writeFile(targetPath, `${lines.join("\n")}\n`);
    await git(partialRepo, "add", "f.txt");
    lines[17] = "line18 unstaged";
    await writeFile(targetPath, `${lines.join("\n")}\n`);

    const before = await statusForRepositories(fixtureRoot, [partialRepo]);
    expect(before[0]?.status).toMatchObject({ staged: 1, unstaged: 1 });

    // The default commit (no stageAll, no stagePaths) — what the UI sends.
    const result = await commitInRepo(partialRepo, fixtureRoot, "only the staged hunk", false, []);
    expect(result.ok).toBe(true);

    const headContent = await git(partialRepo, "show", "HEAD:f.txt");
    expect(headContent).toContain("line2 staged");
    expect(headContent).toContain("line18");
    expect(headContent).not.toContain("line18 unstaged");

    const after = await statusForRepositories(fixtureRoot, [partialRepo]);
    expect(after[0]?.status).toMatchObject({ staged: 0, unstaged: 1 });
    const worktreeDiff = await git(partialRepo, "diff");
    expect(worktreeDiff).toContain("line18 unstaged");
  }, 30_000);

  it("treats explicitly listed paths literally: staging notes*.txt does not stage notes-old.txt", async () => {
    const globRepo = path.join(fixtureRoot, "glob");
    await initRepo(globRepo);
    const literalPath = path.join(globRepo, "notes*.txt");
    const siblingPath = path.join(globRepo, "notes-old.txt");
    await writeFile(literalPath, "literal v1\n");
    await writeFile(siblingPath, "sibling v1\n");
    await commitAll(globRepo, "glob init");
    await writeFile(literalPath, "literal v2\n");
    await writeFile(siblingPath, "sibling v2\n");

    // Stage only the literally-named file (pathspec globbing would also
    // match its sibling without --literal-pathspecs).
    expect((await stagePaths(globRepo, fixtureRoot, ["notes*.txt"], true)).ok).toBe(true);
    let status = await statusForRepositories(fixtureRoot, [globRepo]);
    expect(status[0]?.status).toMatchObject({ staged: 1, unstaged: 1 });
    expect(status[0]?.status?.files.find((f) => f.path === "notes-old.txt")?.indexStatus).toBe(" ");

    // Unstaging is literal too.
    expect((await stagePaths(globRepo, fixtureRoot, ["notes*.txt"], false)).ok).toBe(true);
    status = await statusForRepositories(fixtureRoot, [globRepo]);
    expect(status[0]?.status).toMatchObject({ staged: 0, unstaged: 2 });

    // And the explicit-paths branch of commit stays literal.
    const committed = await commitInRepo(globRepo, fixtureRoot, "literal only", false, ["notes*.txt"]);
    expect(committed.ok).toBe(true);
    expect(await git(globRepo, "show", "HEAD:notes*.txt")).toContain("literal v2");
    expect(await git(globRepo, "show", "HEAD:notes-old.txt")).toContain("sibling v1");
    status = await statusForRepositories(fixtureRoot, [globRepo]);
    expect(status[0]?.status).toMatchObject({ staged: 0, unstaged: 1 });
  }, 30_000);

  it("unstaging a staged rename with both paths empties the index and keeps the file in the worktree", async () => {
    const renameRepo = path.join(fixtureRoot, "rename");
    await initRepo(renameRepo);
    await writeFile(path.join(renameRepo, "old.txt"), "renamed content\n");
    await commitAll(renameRepo, "rename init");
    await git(renameRepo, "mv", "old.txt", "new.txt");

    let status = await statusForRepositories(fixtureRoot, [renameRepo]);
    expect(status[0]?.status?.files).toContainEqual(
      expect.objectContaining({ path: "new.txt", originalPath: "old.txt", indexStatus: "R" }),
    );

    // Both paths, as the UI sends for the rename row.
    expect((await stagePaths(renameRepo, fixtureRoot, ["new.txt", "old.txt"], false)).ok).toBe(true);
    const cached = await runGit(renameRepo, ["diff", "--cached", "--quiet"]);
    expect(cached.code).toBe(0); // index empty: no staged deletion left behind
    status = await statusForRepositories(fixtureRoot, [renameRepo]);
    expect(status[0]?.status).toMatchObject({ staged: 0 });
    expect(status[0]?.status?.files).toContainEqual(
      expect.objectContaining({ path: "new.txt", kind: "untracked" }),
    );
    await expect(readFile(path.join(renameRepo, "new.txt"), "utf8")).resolves.toContain(
      "renamed content",
    );
  }, 30_000);

  it("unstages 251 staged renames at once (502 expanded paths, batched)", async () => {
    const massRepo = path.join(fixtureRoot, "mass-rename");
    await initRepo(massRepo);
    for (let i = 0; i < 251; i += 1) {
      await writeFile(path.join(massRepo, `old${i}.txt`), `content ${i}\n`);
    }
    await commitAll(massRepo, "mass init");
    for (let i = 0; i < 251; i += 1) {
      await rename(path.join(massRepo, `old${i}.txt`), path.join(massRepo, `new${i}.txt`));
    }
    await git(massRepo, "add", "-A");

    const paths = Array.from({ length: 251 }, (_, i) => [`new${i}.txt`, `old${i}.txt`]).flat();
    expect(paths).toHaveLength(502);
    expect((await stagePaths(massRepo, fixtureRoot, paths, false)).ok).toBe(true);
    const cached = await runGit(massRepo, ["diff", "--cached", "--quiet"]);
    expect(cached.code).toBe(0);
    const status = await statusForRepositories(fixtureRoot, [massRepo]);
    expect(status[0]?.status?.staged).toBe(0);
  }, 60_000);

  it("is atomic: a missing path after the first 100 leaves the index unchanged (stage and unstage)", async () => {
    const atomicRepo = path.join(fixtureRoot, "atomic");
    await initRepo(atomicRepo);
    const names = Array.from({ length: 101 }, (_, i) => `f${String(i).padStart(3, "0")}.txt`);
    for (const name of names) await writeFile(path.join(atomicRepo, name), `${name} v1\n`);
    await commitAll(atomicRepo, "atomic init");
    for (const name of names) await writeFile(path.join(atomicRepo, name), `${name} v2\n`);

    // Stage: the list contains a nonexistent path at position 101 —
    // nothing may reach the index.
    const withMissing = [...names.slice(0, 100), "missing.txt", names[100]!];
    const failedStage = await stagePaths(atomicRepo, fixtureRoot, withMissing, true);
    expect(failedStage.ok).toBe(false);
    expect((await runGit(atomicRepo, ["diff", "--cached", "--quiet"])).code).toBe(0);

    // Stage everything for real, then the same shape of failure on
    // unstage must leave the full index intact.
    expect((await stagePaths(atomicRepo, fixtureRoot, names, true)).ok).toBe(true);
    const failedUnstage = await stagePaths(atomicRepo, fixtureRoot, withMissing, false);
    expect(failedUnstage.ok).toBe(false);
    const status = await statusForRepositories(fixtureRoot, [atomicRepo]);
    expect(status[0]?.status?.staged).toBe(101);
  }, 60_000);
});

describe("pull fast-forwards one repository from its upstream", () => {
  let pullRoot: string;
  let remote: string;
  let clone: string;
  let other: string;

  beforeAll(async () => {
    pullRoot = await mkdtemp(path.join(tmpdir(), "nested-git-pull-"));
    remote = path.join(pullRoot, "remote.git");
    const seed = path.join(pullRoot, "seed");
    clone = path.join(pullRoot, "clone");
    other = path.join(pullRoot, "other");

    await git(pullRoot, "init", "-q", "-b", "main", "--bare", remote);
    await initRepo(seed);
    await writeFile(path.join(seed, "a.txt"), "one\n");
    await commitAll(seed, "seed");
    await git(seed, "remote", "add", "origin", remote);
    await git(seed, "push", "-q", "-u", "origin", "main");

    for (const dir of [clone, other]) {
      const cloned = await runGit(null, ["clone", "-q", remote, dir]);
      if (cloned.code !== 0) throw new Error(cloned.stderr);
      await git(dir, "config", "user.email", "test@example.com");
      await git(dir, "config", "user.name", "Test");
    }
  }, 60_000);

  afterAll(async () => {
    await rm(pullRoot, { recursive: true, force: true });
  });

  it("reports up to date when the upstream has nothing new", async () => {
    const result = await pullRepository(clone, pullRoot);
    expect(result).toMatchObject({ ok: true, branch: "main" });
    expect(result.message).toContain("already up to date with origin/main");
  }, 30_000);

  it("fast-forwards a clean branch when the upstream moved ahead", async () => {
    await writeFile(path.join(other, "b.txt"), "two\n");
    await commitAll(other, "upstream: add b");
    await git(other, "push", "-q", "origin", "main");

    const result = await pullRepository(clone, pullRoot);
    expect(result.ok).toBe(true);
    expect(result.message).toBe("Pulled origin/main into main in clone");
    expect((await git(clone, "rev-parse", "HEAD")).trim()).toBe(result.sha);
    expect(await readFile(path.join(clone, "b.txt"), "utf8")).toBe("two\n");
  }, 30_000);

  it("refuses a diverged branch: no merge commit, HEAD unchanged", async () => {
    await writeFile(path.join(clone, "local.txt"), "local\n");
    await commitAll(clone, "local: add local");
    const before = (await git(clone, "rev-parse", "HEAD")).trim();
    await writeFile(path.join(other, "c.txt"), "three\n");
    await commitAll(other, "upstream: add c");
    await git(other, "push", "-q", "origin", "main");

    const result = await pullRepository(clone, pullRoot);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/diverged.*cannot be fast-forwarded/);
    expect((await git(clone, "rev-parse", "HEAD")).trim()).toBe(before);
    // HEAD has exactly one parent: no merge commit was created.
    expect((await git(clone, "rev-list", "--parents", "-n", "1", "HEAD")).trim().split(" ")).toHaveLength(2);
  }, 30_000);

  it("refuses a detached HEAD", async () => {
    const sha = (await git(clone, "rev-parse", "HEAD")).trim();
    await git(clone, "checkout", "-q", "--detach", sha);
    const result = await pullRepository(clone, pullRoot);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("detached HEAD");
    await git(clone, "checkout", "-q", "main");
  }, 30_000);

  it("refuses a branch that has no upstream", async () => {
    await git(clone, "checkout", "-q", "-b", "scratch");
    const result = await pullRepository(clone, pullRoot);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("no upstream");
    expect(result.branch).toBe("scratch");
  }, 30_000);
});

describe("fetch refreshes the remote state and touches nothing else", () => {
  let fetchRoot: string;
  let remote: string;
  let clone: string;
  let other: string;

  beforeAll(async () => {
    fetchRoot = await mkdtemp(path.join(tmpdir(), "nested-git-fetch-"));
    remote = path.join(fetchRoot, "remote.git");
    const seed = path.join(fetchRoot, "seed");
    clone = path.join(fetchRoot, "clone");
    other = path.join(fetchRoot, "other");

    await git(fetchRoot, "init", "-q", "-b", "main", "--bare", remote);
    await initRepo(seed);
    await writeFile(path.join(seed, "a.txt"), "one\n");
    await commitAll(seed, "seed");
    await git(seed, "remote", "add", "origin", remote);
    await git(seed, "push", "-q", "-u", "origin", "main");

    for (const dir of [clone, other]) {
      const cloned = await runGit(null, ["clone", "-q", remote, dir]);
      if (cloned.code !== 0) throw new Error(cloned.stderr);
      await git(dir, "config", "user.email", "test@example.com");
      await git(dir, "config", "user.name", "Test");
    }
  }, 60_000);

  afterAll(async () => {
    await rm(fetchRoot, { recursive: true, force: true });
  });

  it("counts new upstream commits only after the fetch, and leaves HEAD and files alone", async () => {
    await writeFile(path.join(other, "b.txt"), "two\n");
    await commitAll(other, "upstream: add b");
    await git(other, "push", "-q", "origin", "main");

    const head = (await git(clone, "rev-parse", "HEAD")).trim();
    const before = await statusForRepositories(fetchRoot, [clone]);
    expect(before[0]?.status).toMatchObject({ behind: 0 });

    const fetched = await fetchRepository(clone, fetchRoot);
    expect(fetched).toMatchObject({ ok: true, message: "Fetched clone: 1 incoming commit" });
    const after = await statusForRepositories(fetchRoot, [clone]);
    expect(after[0]?.status).toMatchObject({ ahead: 0, behind: 1 });
    expect((await git(clone, "rev-parse", "HEAD")).trim()).toBe(head);
    await expect(readFile(path.join(clone, "b.txt"), "utf8")).rejects.toThrow();
  }, 30_000);

  it("says nothing is new once the clone has caught up", async () => {
    await git(clone, "merge", "--ff-only", "-q", "origin/main");
    const result = await fetchRepository(clone, fetchRoot);
    expect(result).toMatchObject({ ok: true, message: "Fetched clone: nothing new on the remote" });
  }, 30_000);

  it("names a diverged branch, so a pull is not worth trying", async () => {
    await writeFile(path.join(clone, "local.txt"), "local\n");
    await commitAll(clone, "local: add local");
    await writeFile(path.join(other, "c.txt"), "three\n");
    await commitAll(other, "upstream: add c");
    await git(other, "push", "-q", "origin", "main");

    const result = await fetchRepository(clone, fetchRoot);
    expect(result.message).toBe("Fetched clone: diverged (↑1 ↓1), so a pull cannot fast-forward");
    await git(clone, "reset", "-q", "--hard", "origin/main");
  }, 30_000);

  it("drops remote-tracking refs the remote deleted, so the branch reads upstream gone", async () => {
    await git(other, "push", "-q", "origin", "main:refs/heads/topic");
    await git(clone, "fetch", "-q", "origin");
    await git(clone, "checkout", "-q", "-b", "topic", "--track", "origin/topic");
    await git(other, "push", "-q", "origin", "--delete", "topic");

    const fetched = await fetchRepository(clone, fetchRoot);
    expect(fetched.ok).toBe(true);
    const status = await statusForRepositories(fetchRoot, [clone]);
    expect(status[0]?.status).toMatchObject({ branch: "topic", upstreamGone: true });
    await git(clone, "checkout", "-q", "main");
  }, 30_000);

  it("reports a repository without any remote instead of guessing", async () => {
    const solo = path.join(fetchRoot, "solo");
    await initRepo(solo);
    await writeFile(path.join(solo, "x.txt"), "x\n");
    await commitAll(solo, "solo");

    const result = await fetchRepository(solo, fetchRoot);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/remote/i);
  }, 30_000);
});
