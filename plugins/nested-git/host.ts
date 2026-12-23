// Host entry: runs on the Host Daemon that owns the workspace files.
// The server resolves the target host + root path; this worker walks the
// tree and shells out to `git` there, so a remote environment's repos are
// read and mutated on the machine that holds them. Every handler passes
// `rootPath` into the core, which canonicalizes paths and verifies (via
// git itself) that `repoPath` is exactly a repository root inside the
// workspace — so a subdirectory or an escaping symlink can never make
// git operate on a parent or external repository.

import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract";
import {
  branchesForRepo,
  commitInRepo,
  diffForRepo,
  discoverRepositories,
  fetchRepository,
  historyForRepo,
  pullRepository,
  stagePaths,
  statusForRepositories,
  switchBranch,
} from "./git-host-core";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    discover: async ({ rootPath, maxDepth, maxRepositories, excludeNames }, context) =>
      discoverRepositories(
        rootPath,
        { maxDepth, maxRepositories, excludeNames },
        context.signal,
      ),
    status: async ({ rootPath, repositories }, context) => ({
      results: await statusForRepositories(rootPath, repositories, context.signal),
    }),
    diff: async ({ rootPath, repoPath, filePath }, context) =>
      diffForRepo(repoPath, rootPath, filePath, context.signal),
    branches: async ({ rootPath, repoPath, query, limit }, context) =>
      branchesForRepo(repoPath, rootPath, query, limit, context.signal),
    history: async ({ rootPath, repoPath, limit }, context) =>
      historyForRepo(repoPath, rootPath, limit, context.signal),
    stage: async ({ rootPath, repoPath, paths, staged }, context) =>
      stagePaths(repoPath, rootPath, paths, staged, context.signal),
    switchBranch: async ({ rootPath, repoPath, branch, create, fromBranch }, context) =>
      switchBranch(repoPath, rootPath, branch, create, fromBranch, context.signal),
    commit: async ({ rootPath, repoPath, message, stageAll, stagePaths: paths }, context) =>
      commitInRepo(repoPath, rootPath, message, stageAll, paths, context.signal),
    pull: async ({ rootPath, repoPath }, context) =>
      pullRepository(repoPath, rootPath, context.signal),
    fetch: async ({ rootPath, repoPath }, context) =>
      fetchRepository(repoPath, rootPath, context.signal),
  },
});
