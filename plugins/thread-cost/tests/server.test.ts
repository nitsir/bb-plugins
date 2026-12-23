// Drives the real server factory through the fake plugin host: thread ->
// Pi session identity resolution (thread events), the local transcript scan,
// a remote host scan, and the keyed `costs` RPC the app reads.
import assert from "node:assert/strict";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

const T1 = "2026-12-21T10:00:00.000Z";
const T2 = "2026-12-21T10:05:00.000Z";

let home: string;
let savedHome: string | undefined;

function assistantLine(total: number, fromProvider: boolean, ts: string): string {
  return JSON.stringify({
    type: "message",
    id: `a-${ts}`,
    timestamp: ts,
    message: {
      role: "assistant",
      provider: "openrouter",
      model: "meta/muse-ember-1.1",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, totalFromProvider: fromProvider },
      },
      timestamp: Date.parse(ts),
    },
  });
}

function userLine(ts: string): string {
  return JSON.stringify({
    type: "message",
    id: `u-${ts}`,
    timestamp: ts,
    message: { role: "user", content: [], timestamp: Date.parse(ts) },
  });
}

beforeEach(async () => {
  savedHome = process.env.HOME;
  home = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bb-thread-cost-home-"));
  process.env.HOME = home;
  const sessions = NodePath.join(home, ".bb", "plugins", "provider-pi", "bridge-data", "sessions");
  await NodeFS.mkdir(sessions, { recursive: true });
  await NodeFS.writeFile(
    NodePath.join(sessions, "pi_local1.jsonl"),
    `${[userLine(T1), assistantLine(0.001, true, T1), assistantLine(0.002, false, T2)].join("\n")}\n`,
  );
});

afterEach(async () => {
  process.env.HOME = savedHome;
  await NodeFS.rm(home, { recursive: true, force: true });
});

function thread(overrides: Record<string, unknown>) {
  return {
    id: "thr_local",
    providerId: "pi",
    status: "idle",
    updatedAt: 1000,
    deletedAt: null,
    ...overrides,
  };
}

test("costs RPC resolves identities and merges local + remote session scans", async () => {
  const threads = [
    thread({ id: "thr_local" }),
    thread({ id: "thr_remote" }),
    thread({ id: "thr_other", providerId: "claude-code" }),
  ];
  const identities: Record<string, string> = {
    thr_local: "pi_local1",
    thr_remote: "pi_remote1",
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "thread-cost",
    sdk: {
      threads: {
        list: async () => threads,
        events: {
          list: async ({ threadId }: { threadId: string }) => [
            { seq: 1, type: "thread/identity", data: { providerThreadId: identities[threadId] } },
          ],
        },
      },
      hosts: {
        list: async () => [
          { id: "host_local", name: "local", status: "connected", lifecycle: { phase: "active" } },
          { id: "host_remote", name: "remote", status: "connected", lifecycle: { phase: "active" } },
        ],
      },
      system: {
        config: async () => ({ primaryHostId: "host_local" }),
      },
    },
    experimental_callHostRpc: async (call) => {
      const { method, input } = call as { method: string; input: { sessionIds?: string[] } };
      assert.equal(method, "piCosts");
      assert.deepEqual(input.sessionIds, ["pi_remote1"]);
      return {
        sessions: {
          pi_remote1: {
            calls: 4,
            sessionUsd: 0.04,
            sessionEstimated: false,
            sessionUnknownCost: false,
            lastTurnUsd: 0.01,
            lastTurnEstimated: false,
            lastTurnUnknownCost: false,
            lastUserAtMs: Date.parse(T2),
          },
        },
      };
    },
  });
  await plugin(bb);
  try {
    const result = await harness.behavior.callRpc("costs", {
      keys: ["thr_local", "thr_remote", "thr_other", "thr_missing"],
    });
    assert.deepEqual(result, {
      thr_local: {
        sessionUsd: 0.003,
        sessionEstimated: true,
        lastTurnUsd: 0.003,
        lastTurnEstimated: true,
        calls: 2,
      },
      thr_remote: {
        sessionUsd: 0.04,
        sessionEstimated: false,
        lastTurnUsd: 0.01,
        lastTurnEstimated: false,
        calls: 4,
      },
      thr_other: null,
      thr_missing: null,
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("a Pi thread with no identity events yet reads as null, not zero", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "thread-cost",
    sdk: {
      threads: {
        list: async () => [thread({ id: "thr_new" })],
        events: { list: async () => [] },
      },
      hosts: { list: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
  });
  await plugin(bb);
  try {
    const result = await harness.behavior.callRpc("costs", { keys: ["thr_new"] });
    assert.deepEqual(result, { thr_new: null });
  } finally {
    await harness.lifecycle.dispose();
  }
});
