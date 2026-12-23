import assert from "node:assert/strict";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, test } from "node:test";
import { aggregateThreadCost } from "../lib/aggregate";
import type { SessionCost } from "../lib/contract";
import { formatBannerText, formatCalls, formatUsd } from "../lib/format";
import { PiCostScanner } from "../lib/pi-cost";

const tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => NodeFS.rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bb-thread-cost-"));
  tmpDirs.push(dir);
  return dir;
}

function userLine(ts: string): string {
  return JSON.stringify({
    type: "message",
    id: `u-${ts}`,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.parse(ts) },
  });
}

function assistantLine(total: number | null, fromProvider: boolean | undefined, ts: string): string {
  const cost: Record<string, unknown> = {
    input: total ?? 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: total ?? 0,
  };
  if (fromProvider !== undefined) cost.totalFromProvider = fromProvider;
  return JSON.stringify({
    type: "message",
    id: `a-${ts}-${Math.random()}`,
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
        ...(total === null ? {} : { cost }),
      },
      timestamp: Date.parse(ts),
    },
  });
}

async function writeSession(dir: string, name: string, lines: string[]): Promise<string> {
  const path = NodePath.join(dir, name);
  await NodeFS.writeFile(path, `${lines.join("\n")}\n`);
  return path;
}

const T1 = "2026-12-21T10:00:00.000Z";
const T2 = "2026-12-21T10:05:00.000Z";
const T3 = "2026-12-21T10:10:00.000Z";

test("session total sums cost.total; last turn resets at each user message", async () => {
  const dir = await tempDir();
  await writeSession(dir, "pi_s1.jsonl", [
    userLine(T1),
    assistantLine(0.001, true, T1),
    assistantLine(0.002, true, T2),
    userLine(T3),
    assistantLine(0.003, true, T3),
  ]);
  const scanner = new PiCostScanner({ dirs: [dir] });
  const costs = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(costs.pi_s1?.calls, 3);
  assert.equal(costs.pi_s1?.sessionUsd, 0.006);
  assert.equal(costs.pi_s1?.sessionEstimated, false);
  assert.equal(costs.pi_s1?.lastTurnUsd, 0.003);
  assert.equal(costs.pi_s1?.lastUserAtMs, Date.parse(T3));
});

test("calculated (non-provider) nonzero cost is estimated; zero cost is not", async () => {
  const dir = await tempDir();
  await writeSession(dir, "pi_s1.jsonl", [
    userLine(T1),
    assistantLine(0, undefined, T1), // free/failed call, no totalFromProvider
    assistantLine(0.01, false, T2), // calculated by Pi (e.g. direct DeepSeek)
  ]);
  const scanner = new PiCostScanner({ dirs: [dir] });
  const costs = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(costs.pi_s1?.sessionEstimated, true);
  assert.equal(costs.pi_s1?.sessionUsd, 0.01);

  await writeSession(dir, "pi_s2.jsonl", [userLine(T1), assistantLine(0, undefined, T1)]);
  const costs2 = await scanner.costsForSessions(["pi_s2"]);
  assert.equal(costs2.pi_s2?.sessionUsd, 0);
  assert.equal(costs2.pi_s2?.sessionEstimated, false);
});

test("a call without recorded cost counts as a call and marks the total unknown", async () => {
  const dir = await tempDir();
  await writeSession(dir, "pi_s1.jsonl", [
    userLine(T1),
    assistantLine(null, undefined, T1),
    assistantLine(0.005, true, T2),
  ]);
  const scanner = new PiCostScanner({ dirs: [dir] });
  const costs = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(costs.pi_s1?.calls, 2);
  assert.equal(costs.pi_s1?.sessionUsd, 0.005);
  assert.equal(costs.pi_s1?.sessionUnknownCost, true);
});

test("incomplete trailing lines are held and never double-counted", async () => {
  const dir = await tempDir();
  const path = await writeSession(dir, "pi_s1.jsonl", [userLine(T1), assistantLine(0.001, true, T1)]);
  const scanner = new PiCostScanner({ dirs: [dir] });
  const first = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(first.pi_s1?.sessionUsd, 0.001);

  // Append half of the next assistant line: not counted yet.
  const second = assistantLine(0.002, true, T2);
  const half = second.slice(0, Math.floor(second.length / 2));
  await NodeFS.appendFile(path, half);
  const mid = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(mid.pi_s1?.sessionUsd, 0.001);
  assert.equal(mid.pi_s1?.calls, 1);

  // Complete the line: counted exactly once, previous total unchanged.
  await NodeFS.appendFile(path, `${second.slice(half.length)}\n`);
  const done = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(done.pi_s1?.sessionUsd, 0.003);
  assert.equal(done.pi_s1?.calls, 2);
});

test("a rewritten (shorter) file is reparsed from the start", async () => {
  const dir = await tempDir();
  const path = await writeSession(dir, "pi_s1.jsonl", [
    userLine(T1),
    assistantLine(0.001, true, T1),
    assistantLine(0.002, true, T2),
  ]);
  const scanner = new PiCostScanner({ dirs: [dir] });
  assert.equal((await scanner.costsForSessions(["pi_s1"])).pi_s1?.sessionUsd, 0.003);

  await NodeFS.writeFile(path, `${userLine(T3)}\n${assistantLine(0.01, true, T3)}\n`);
  const costs = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(costs.pi_s1?.sessionUsd, 0.01);
  assert.equal(costs.pi_s1?.calls, 1);
});

test("malformed lines are skipped without losing the rest of the file", async () => {
  const dir = await tempDir();
  await writeSession(dir, "pi_s1.jsonl", [
    userLine(T1),
    "{not json",
    assistantLine(0.004, true, T2),
  ]);
  const scanner = new PiCostScanner({ dirs: [dir] });
  const costs = await scanner.costsForSessions(["pi_s1"]);
  assert.equal(costs.pi_s1?.sessionUsd, 0.004);
});

test("standalone Pi naming resolves by header session id", async () => {
  const dir = await tempDir();
  const sub = NodePath.join(dir, "--some-cwd--");
  await NodeFS.mkdir(sub);
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "01aria-session-uuid",
    timestamp: T1,
    cwd: "/somewhere",
  });
  await writeSession(sub, "2026-12-21T10-00-00-000Z_01aria-session-uuid.jsonl", [
    header,
    userLine(T1),
    assistantLine(0.007, false, T2),
  ]);
  const scanner = new PiCostScanner({ dirs: [dir] });
  const costs = await scanner.costsForSessions(["01aria-session-uuid"]);
  assert.equal(costs["01aria-session-uuid"]?.sessionUsd, 0.007);
  assert.equal(costs["01aria-session-uuid"]?.sessionEstimated, true);
});

test("a symlinked sessions directory does not double-count", async () => {
  const dir = await tempDir();
  const real = NodePath.join(dir, "real");
  await NodeFS.mkdir(real);
  const link = NodePath.join(dir, "link");
  await NodeFS.symlink(real, link);
  await writeSession(real, "pi_s1.jsonl", [userLine(T1), assistantLine(0.002, true, T2)]);
  const scanner = new PiCostScanner({ dirs: [link, real] });
  const costs = await scanner.costsForSessions(["pi_s1", "pi_s1"]);
  assert.equal(costs.pi_s1?.sessionUsd, 0.002);
  assert.equal(costs.pi_s1?.calls, 1);
});

test("missing sessions are absent, not zero", async () => {
  const dir = await tempDir();
  const scanner = new PiCostScanner({ dirs: [dir] });
  const costs = await scanner.costsForSessions(["pi_nope"]);
  assert.deepEqual(costs, {});
});

function session(partial: Partial<SessionCost>): SessionCost {
  return {
    calls: 0,
    sessionUsd: null,
    sessionEstimated: false,
    sessionUnknownCost: false,
    lastTurnUsd: null,
    lastTurnEstimated: false,
    lastTurnUnknownCost: false,
    lastUserAtMs: null,
    ...partial,
  };
}

test("thread aggregation sums sessions and takes the newest session's last turn", () => {
  const old = session({
    calls: 5,
    sessionUsd: 0.02,
    lastTurnUsd: 0.006,
    lastUserAtMs: Date.parse(T1),
  });
  const current = session({
    calls: 2,
    sessionUsd: 0.004,
    sessionEstimated: true,
    lastTurnUsd: 0.004,
    lastTurnEstimated: true,
    lastUserAtMs: Date.parse(T3),
  });
  const cost = aggregateThreadCost(["pi_old", "pi_new", "pi_missing"], {
    pi_old: old,
    pi_new: current,
  });
  assert.equal(cost.foundAny, true);
  assert.equal(cost.sessionUsd, 0.024);
  assert.equal(cost.sessionEstimated, true); // one part calculated
  assert.equal(cost.lastTurnUsd, 0.004); // not 0.006 + 0.004
  assert.equal(cost.lastTurnEstimated, true);
  assert.equal(cost.calls, 7);
});

test("thread aggregation with no readable session reports absent money", () => {
  const cost = aggregateThreadCost(["pi_gone"], {});
  assert.equal(cost.foundAny, false);
  assert.equal(cost.sessionUsd, null);
  assert.equal(cost.lastTurnUsd, null);
  assert.equal(cost.calls, 0);
});

test("unknown-cost calls make the aggregated total approximate", () => {
  const cost = aggregateThreadCost(["pi_s1"], {
    pi_s1: session({ calls: 1, sessionUsd: 0.001, sessionUnknownCost: true }),
  });
  assert.equal(cost.sessionEstimated, true);
});

test("formatting follows the display rules", () => {
  assert.equal(formatUsd(0.0432, false), "$0.0432");
  assert.equal(formatUsd(0.0432, true), "~$0.0432");
  assert.equal(formatUsd(0, false), "$0.0000");
  assert.equal(formatUsd(null, false), "—");
  assert.equal(formatCalls(1), "1 call");
  assert.equal(formatCalls(28), "28 calls");
  assert.equal(
    formatBannerText({
      sessionUsd: 0.0432,
      sessionEstimated: false,
      lastTurnUsd: 0.0124,
      lastTurnEstimated: true,
      calls: 28,
    }),
    "Last turn: ~$0.0124 · Session: $0.0432 · 28 calls",
  );
  assert.equal(
    formatBannerText({
      sessionUsd: null,
      sessionEstimated: false,
      lastTurnUsd: null,
      lastTurnEstimated: false,
      calls: 0,
    }),
    "Last turn: — · Session: — · 0 calls",
  );
});

test("remote daemon layout under ~/.bb-machines/<server>/ is searched", async () => {
  const home = await tempDir();
  const sessions = NodePath.join(
    home,
    ".bb-machines",
    "some-server.ts.net",
    "plugins",
    "provider-pi",
    "bridge-data",
    "sessions",
  );
  await NodeFS.mkdir(sessions, { recursive: true });
  await writeSession(sessions, "pi_remote.jsonl", [
    userLine(T1),
    assistantLine(0.009, true, T2),
  ]);
  const scanner = new PiCostScanner({ homeDir: home });
  const costs = await scanner.costsForSessions(["pi_remote"]);
  assert.equal(costs.pi_remote?.sessionUsd, 0.009);
});

test("extraDirs are searched after the defaults", async () => {
  const dir = await tempDir();
  await writeSession(dir, "pi_extra.jsonl", [userLine(T1), assistantLine(0.004, true, T2)]);
  const scanner = new PiCostScanner({ dirs: [], extraDirs: [dir] });
  const costs = await scanner.costsForSessions(["pi_extra"]);
  assert.equal(costs.pi_extra?.sessionUsd, 0.004);
});
