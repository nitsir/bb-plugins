// @vitest-environment jsdom
import type { ComponentType } from "react";
import { act, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalThreadTabProps,
  PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import { describe, expect, it, vi } from "vitest";
import type { OverviewOutput, RepoStatus } from "./contract";

function makeStatus(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    branch: "main",
    upstream: null,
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

const overview: OverviewOutput = {
  hostId: "host_1",
  rootPath: "/ws/root",
  label: "Fixture workspace",
  message: null,
  fetchedAt: "2026-01-01T00:00:00.000Z",
  truncated: false,
  scannedDirs: 9,
  gitVersion: "git version 2.50.0",
  repositories: [
    {
      path: "/ws/root",
      relativePath: ".",
      kind: "worktree",
      ok: true,
      message: null,
      status: makeStatus(),
    },
    {
      path: "/ws/root/packages/inner",
      relativePath: "packages/inner",
      kind: "worktree",
      ok: true,
      message: null,
      status: makeStatus({
        branch: "feature-x",
        clean: false,
        unstaged: 1,
        insertions: 3,
        deletions: 1,
        files: [
          {
            path: "inner.txt",
            indexStatus: " ",
            worktreeStatus: "M",
            originalPath: null,
            kind: "tracked",
          },
        ],
      }),
    },
  ],
  totals: {
    repositories: 2,
    dirty: 1,
    clean: 1,
    inaccessible: 0,
    staged: 0,
    unstaged: 1,
    untracked: 0,
    conflicted: 0,
  },
};

/** The thread tab, plus an overview whose inner repository carries `status`. */
async function innerStatusCase(status: Partial<RepoStatus>) {
  const app = await loadPluginApp(() => import("./app"));
  const tab = app.tabs.find((registration) => registration.id === "nested-git");
  const fixedTab = tab as { component: ComponentType<ExperimentalThreadTabProps> };
  const inner = overview.repositories[1]!;
  const withStatus: OverviewOutput = {
    ...overview,
    repositories: [overview.repositories[0]!, { ...inner, status: { ...inner.status!, ...status } }],
  };
  return { fixedTab, withStatus };
}

describe("thread tab UI", () => {
  it("shows each nested repository with its branch and opens its grouped diff", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const tab = app.tabs.find((registration) => registration.id === "nested-git");
    expect(tab).toBeDefined();

    const fixedTab = tab as { component: ComponentType<ExperimentalThreadTabProps> };
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        rpc: {
          overview: () => overview,
          repoDiff: () => ({
            ok: true,
            message: null,
            repoPath: "/ws/root/packages/inner",
            files: [
              {
                path: "inner.txt",
                status: "modified",
                patch: "diff --git a/inner.txt b/inner.txt\n--- a/inner.txt\n+++ b/inner.txt\n@@ -1 +1 @@\n-old\n+new\n",
                binary: false,
                truncated: false,
              },
            ],
            totalFiles: 1,
            truncated: false,
          }),
        },
      },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      expect(await slot.findByText(/feature-x/)).toBeTruthy();
      expect(slot.getByText(/1 dirty/)).toBeTruthy();

      // The inner repo is the second card; its Diff button opens the panel.
      const diffButtons = slot.getAllByRole("button", { name: /Diff/ });
      (diffButtons[1] as HTMLElement).click();
      expect(await slot.findByText("inner.txt")).toBeTruthy();
      expect((slot.inspection.rpcCalls as { method: string }[]).map((call) => call.method)).toContain(
        "repoDiff",
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("Pull says how many commits are waiting, and pulls that repository", async () => {
    const { fixedTab, withStatus } = await innerStatusCase({ upstream: "origin/feature-x", behind: 2 });
    let pullCaptured: unknown = null;
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        rpc: {
          overview: () => withStatus,
          pullRepo: (input: unknown) => {
            pullCaptured = input;
            return {
              ok: true,
              message: "Pulled origin/feature-x into feature-x in inner",
              sha: "fed9876",
              branch: "feature-x",
            };
          },
        },
      },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      // The root repo has no upstream, so its Pull is disabled and says why.
      expect((slot.getByRole("button", { name: "Pull" }) as HTMLButtonElement).disabled).toBe(true);
      expect(slot.getByText("No upstream branch is set for this branch")).toBeTruthy();

      const innerPull = slot.getByRole("button", { name: "Pull ↓2" }) as HTMLButtonElement;
      expect(innerPull.disabled).toBe(false);
      innerPull.click();
      await vi.waitFor(() => expect(pullCaptured).not.toBeNull());
      expect(pullCaptured).toMatchObject({
        target: { kind: "environment", environmentId: "env_1" },
        repoPath: "/ws/root/packages/inner",
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("Pull all uses the whole workspace even when filtered and no incoming commits were shown", async () => {
    const { fixedTab, withStatus } = await innerStatusCase({ upstream: "origin/feature-x" });
    const [root, inner] = withStatus.repositories;
    const pullRepo = vi.fn(async (input: unknown) => {
      if ((input as { repoPath: string }).repoPath === root!.path) {
        return { ok: false, message: "No upstream", sha: null, branch: null };
      }
      return { ok: true, message: "Pulled", sha: null, branch: "feature-x" };
    });
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      { rpc: { overview: () => withStatus, pullRepo } },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      expect((slot.getByRole("button", { name: "Nothing to pull" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(slot.getByRole("textbox", { name: "Filter repositories" }), {
        target: { value: "nonexistent repository" },
      });
      expect(slot.queryByText("packages/inner")).toBeNull();

      const button = slot.getByRole("button", { name: "Pull all" }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      fireEvent.click(button);

      expect(await slot.findByText(/No upstream$/)).toBeTruthy();
      expect(pullRepo.mock.calls.map(([input]) => input)).toEqual([
        { target: { kind: "environment", environmentId: "env_1" }, repoPath: root!.path },
        { target: { kind: "environment", environmentId: "env_1" }, repoPath: inner!.path },
      ]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("disables Pull when nothing is incoming without asking for a manual fetch", async () => {
    const { fixedTab, withStatus } = await innerStatusCase({ upstream: "origin/feature-x", ahead: 0, behind: 0 });
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      { rpc: { overview: () => withStatus } },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      const nothing = slot.getByRole("button", { name: "Nothing to pull" }) as HTMLButtonElement;
      expect(nothing.disabled).toBe(true);
      expect(slot.queryByText(/Fetch to check/)).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("disables Pull for a diverged branch and explains why", async () => {
    const { fixedTab, withStatus } = await innerStatusCase({ upstream: "origin/feature-x", ahead: 1, behind: 2 });
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      { rpc: { overview: () => withStatus } },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      expect(slot.getByText(/Diverged \(↑1 ↓2\)/)).toBeTruthy();
      // Root (no upstream) and the diverged repo: both Pull buttons are off.
      const pullButtons = slot.getAllByRole("button", { name: "Pull" }) as HTMLButtonElement[];
      expect(pullButtons.map((button) => button.disabled)).toEqual([true, true]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("checks all worktrees on open, updates Pull, and stops polling on unmount", async () => {
    const { fixedTab, withStatus } = await innerStatusCase({ upstream: "origin/feature-x" });
    const target = { kind: "environment", environmentId: "env_1" } as const;
    const root = withStatus.repositories[0]!;
    const inner = withStatus.repositories[1]!;
    let behind = 0;
    const fetchRepo = vi.fn(async (input: unknown) => {
      if ((input as { repoPath: string }).repoPath === root.path) throw new Error("Remote unavailable");
      behind += 1;
      return { ok: true, message: "Fetched", sha: null, branch: null };
    });
    vi.useFakeTimers();
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        experimental_panelTabs: {
          open: true,
          selectedKey: "nested",
          tabs: [{
            key: "nested",
            title: "Nested Git",
            status: null,
            closable: false,
            detail: {
              kind: "plugin",
              pluginId: "nested-git",
              tab: { id: "nested-git", context: { kind: "thread" }, availability: "fixed" },
              params: null,
            },
          }],
        },
        rpc: {
          overview: () => ({
            ...withStatus,
            repositories: [root, { ...inner, status: { ...inner.status!, behind } }],
          }),
          fetchRepo,
        },
      },
    );

    try {
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(fetchRepo.mock.calls.map(([input]) => input)).toEqual([
        { target, repoPath: root.path, background: true },
        { target, repoPath: inner.path, background: true },
      ]);
      expect(slot.getByRole("button", { name: "Pull ↓1" })).toBeTruthy();
      expect(slot.queryByRole("button", { name: "Fetch" })).toBeNull();

      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(fetchRepo).toHaveBeenCalledTimes(4);
      expect(slot.getByRole("button", { name: "Pull ↓2" })).toBeTruthy();

      slot.lifecycle.unmount();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchRepo).toHaveBeenCalledTimes(4);
    } finally {
      slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("commits only the current index by default, even for a partially staged (MM) file", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const tab = app.tabs.find((registration) => registration.id === "nested-git");
    const fixedTab = tab as { component: ComponentType<ExperimentalThreadTabProps> };

    const inner = overview.repositories.find((repo) => repo.relativePath === "packages/inner")!;
    const mmOverview: OverviewOutput = {
      ...overview,
      repositories: [
        overview.repositories[0]!,
        {
          ...inner,
          status: {
            ...inner.status!,
            staged: 1,
            unstaged: 1,
            files: [
              {
                path: "inner.txt",
                indexStatus: "M",
                worktreeStatus: "M",
                originalPath: null,
                kind: "tracked",
              },
            ],
          },
        },
      ],
    };

    let captured: unknown = null;
    let stageCaptured: unknown = null;
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        rpc: {
          overview: () => mmOverview,
          stageFiles: (input: unknown) => {
            stageCaptured = input;
            return { ok: true, message: "Staged 1 file(s) in inner", sha: null, branch: null };
          },
          commitRepo: (input: unknown) => {
            captured = input;
            return { ok: true, message: "Committed in inner: mm commit", sha: "def5678", branch: null };
          },
        },
      },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      const commitButtons = slot.getAllByRole("button", { name: "Commit" });
      (commitButtons[1] as HTMLElement).click();

      // The MM file is pre-selected (it has staged changes); Stage
      // selected must offer its unstaged changes too — keyed off
      // worktreeStatus, not an empty indexStatus.
      ((await slot.findByRole("button", { name: "Stage selected" })) as HTMLElement).click();
      await vi.waitFor(() => expect(stageCaptured).not.toBeNull());
      expect(stageCaptured).toMatchObject({ staged: true, paths: ["inner.txt"] });

      const textarea = (await slot.findByLabelText("Commit message")) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "mm commit" } });
      // The index-only semantics are spelled out next to the button.
      expect(slot.getByText(/Commit writes exactly the 1 staged file/)).toBeTruthy();

      (slot.getByRole("button", { name: /Commit in this repository/ }) as HTMLElement).click();
      await vi.waitFor(() => expect(captured).not.toBeNull());
      // Regression: the default commit must not re-add selected files
      // (that would sweep the unstaged hunk of an MM file into the commit).
      expect(captured).toMatchObject({ stageAll: false, stagePaths: [], message: "mm commit" });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps the index-only commit available when staged files fall beyond the capped files list", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const tab = app.tabs.find((registration) => registration.id === "nested-git");
    const fixedTab = tab as { component: ComponentType<ExperimentalThreadTabProps> };

    const inner = overview.repositories.find((repo) => repo.relativePath === "packages/inner")!;
    // One file is staged in total, but the capped list (filesTruncated)
    // only shows an unstaged file — stagedCount must come from status.
    const truncatedOverview: OverviewOutput = {
      ...overview,
      repositories: [
        overview.repositories[0]!,
        {
          ...inner,
          status: {
            ...inner.status!,
            staged: 1,
            unstaged: 1,
            filesTruncated: true,
            files: [
              {
                path: "other.txt",
                indexStatus: " ",
                worktreeStatus: "M",
                originalPath: null,
                kind: "tracked",
              },
            ],
          },
        },
      ],
    };

    let captured: unknown = null;
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        rpc: {
          overview: () => truncatedOverview,
          commitRepo: (input: unknown) => {
            captured = input;
            return { ok: true, message: "Committed in inner: capped commit", sha: "def5678", branch: null };
          },
        },
      },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      const commitButtons = slot.getAllByRole("button", { name: "Commit" });
      (commitButtons[1] as HTMLElement).click();

      const textarea = (await slot.findByLabelText("Commit message")) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "capped commit" } });
      expect(slot.getByText(/Commit writes exactly the 1 staged file/)).toBeTruthy();

      const commitButton = slot.getByRole("button", {
        name: /Commit in this repository/,
      }) as HTMLButtonElement;
      expect(commitButton.disabled).toBe(false);
      commitButton.click();
      await vi.waitFor(() => expect(captured).not.toBeNull());
      expect(captured).toMatchObject({ stageAll: false, stagePaths: [], message: "capped commit" });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("unstages both paths of a staged rename so no staged deletion is left behind", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const tab = app.tabs.find((registration) => registration.id === "nested-git");
    const fixedTab = tab as { component: ComponentType<ExperimentalThreadTabProps> };

    const inner = overview.repositories.find((repo) => repo.relativePath === "packages/inner")!;
    const renameOverview: OverviewOutput = {
      ...overview,
      repositories: [
        overview.repositories[0]!,
        {
          ...inner,
          status: {
            ...inner.status!,
            staged: 1,
            unstaged: 0,
            clean: false,
            files: [
              {
                path: "new.txt",
                indexStatus: "R",
                worktreeStatus: " ",
                originalPath: "old.txt",
                kind: "tracked",
              },
            ],
          },
        },
      ],
    };

    let stageCaptured: unknown = null;
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        rpc: {
          overview: () => renameOverview,
          stageFiles: (input: unknown) => {
            stageCaptured = input;
            return { ok: true, message: "Unstaged 2 file(s) in inner", sha: null, branch: null };
          },
        },
      },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      const commitButtons = slot.getAllByRole("button", { name: "Commit" });
      (commitButtons[1] as HTMLElement).click();

      ((await slot.findByRole("button", { name: "Unstage selected" })) as HTMLElement).click();
      await vi.waitFor(() => expect(stageCaptured).not.toBeNull());
      // Both sides of the rename: unstaging only new.txt would leave the
      // staged deletion of old.txt in the index for the next commit.
      expect(stageCaptured).toMatchObject({ staged: false, paths: ["new.txt", "old.txt"] });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("unstages only the copy path for a staged copy (C), leaving the source file alone", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const tab = app.tabs.find((registration) => registration.id === "nested-git");
    const fixedTab = tab as { component: ComponentType<ExperimentalThreadTabProps> };

    const inner = overview.repositories.find((repo) => repo.relativePath === "packages/inner")!;
    const copyOverview: OverviewOutput = {
      ...overview,
      repositories: [
        overview.repositories[0]!,
        {
          ...inner,
          status: {
            ...inner.status!,
            staged: 1,
            unstaged: 0,
            clean: false,
            files: [
              {
                path: "copy.txt",
                indexStatus: "C",
                worktreeStatus: " ",
                originalPath: "orig.txt",
                kind: "tracked",
              },
            ],
          },
        },
      ],
    };

    let stageCaptured: unknown = null;
    const slot = renderSlot(
      fixedTab,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        rpc: {
          overview: () => copyOverview,
          stageFiles: (input: unknown) => {
            stageCaptured = input;
            return { ok: true, message: "Unstaged", sha: null, branch: null };
          },
        },
      },
    );

    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      const commitButtons = slot.getAllByRole("button", { name: "Commit" });
      (commitButtons[1] as HTMLElement).click();

      // The copy row is the only selected row; its unstage must send
      // just copy.txt, never orig.txt — the source is a separate file
      // whose own staged changes are managed via its own row.
      ((await slot.findByRole("button", { name: "Unstage selected" })) as HTMLElement).click();
      await vi.waitFor(() => expect(stageCaptured).not.toBeNull());
      expect(stageCaptured).toMatchObject({ staged: false, paths: ["copy.txt"] });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("new-thread panel resolves a reused environment from the composer selection", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const registration = app.newThreadPanelActions.find((entry) => entry.id === "nested-git") as unknown as {
      component: ComponentType<PluginNewThreadPanelProps>;
    };
    expect(registration).toBeDefined();
    const slot = renderSlot(
      registration,
      { projectId: "proj_1", params: null },
      {
        context: { projectId: "proj_1" },
        composer: {
          scope: { kind: "new-thread", projectId: "proj_1" },
          selection: {
            projectId: "proj_1",
            environment: { type: "reuse", environmentId: "env_1" },
          },
        },
        rpc: { overview: () => overview },
      },
    );
    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      expect(slot.getByText(/Reused environment/)).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("new-thread panel resolves an unmanaged folder selected in the composer", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const registration = app.newThreadPanelActions.find((entry) => entry.id === "nested-git") as unknown as {
      component: ComponentType<PluginNewThreadPanelProps>;
    };
    const slot = renderSlot(
      registration,
      { projectId: "proj_1", params: null },
      {
        context: { projectId: "proj_1" },
        composer: {
          scope: { kind: "new-thread", projectId: "proj_1" },
          selection: {
            projectId: "proj_1",
            environment: {
              type: "host",
              hostId: "host_1",
              workspace: { type: "unmanaged", path: "/ws/root" },
            },
          },
        },
        rpc: { overview: () => overview },
      },
    );
    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      expect(slot.getByText(/Unmanaged folder/)).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("new-thread panel falls back to the project folder for project-default", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const registration = app.newThreadPanelActions.find((entry) => entry.id === "nested-git") as unknown as {
      component: ComponentType<PluginNewThreadPanelProps>;
    };
    const slot = renderSlot(
      registration,
      { projectId: "proj_1", params: null },
      {
        context: { projectId: "proj_1" },
        composer: {
          scope: { kind: "new-thread", projectId: "proj_1" },
          selection: { projectId: "proj_1", environment: { type: "project-default" } },
        },
        sdk: {
          projects: {
            get: async () =>
              ({
                id: "proj_1",
                kind: "standard",
                name: "Fixture",
                gitRemoteUrl: null,
                createdAt: 0,
                updatedAt: 0,
                sources: [
                  {
                    id: "src_1",
                    projectId: "proj_1",
                    hostId: "host_1",
                    path: "/ws/root",
                    type: "local_path",
                    isDefault: true,
                    createdAt: 0,
                    updatedAt: 0,
                  },
                ],
              }) as never,
          },
        },
        rpc: { overview: () => overview },
      },
    );
    try {
      expect(await slot.findByText("packages/inner")).toBeTruthy();
      expect(slot.getByText(/Project folder on the project's default host/)).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("new-thread panel explains when the selection creates a fresh workspace on submit", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const registration = app.newThreadPanelActions.find((entry) => entry.id === "nested-git") as unknown as {
      component: ComponentType<PluginNewThreadPanelProps>;
    };
    const slot = renderSlot(
      registration,
      { projectId: null, params: null },
      {
        composer: {
          scope: { kind: "new-thread", projectId: null },
          selection: {
            environment: { type: "host", workspace: { type: "personal" } },
          },
        },
        rpc: { overview: () => overview },
      },
    );
    try {
      expect(await slot.findByText(/creates a fresh workspace on submit/)).toBeTruthy();
      expect(slot.getByRole("button", { name: /Open the Nested Git page/ })).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
