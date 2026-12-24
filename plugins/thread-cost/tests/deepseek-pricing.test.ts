import assert from "node:assert/strict";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, test } from "node:test";
import { isDeepSeekOffPeak } from "../lib/deepseek-pricing";
import { PiCostScanner } from "../lib/pi-cost";

const tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => NodeFS.rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bb-thread-cost-ds-"));
  tmpDirs.push(dir);
  return dir;
}

function userLine(ts: string): string {
  return JSON.stringify({
    type: "message",
    timestamp: ts,
    message: { role: "user", content: [], timestamp: Date.parse(ts) },
  });
}

function assistantLine(options: {
  provider?: string;
  model?: string;
  total: number;
  fromProvider?: boolean;
  ts: string;
}): string {
  const cost: Record<string, unknown> = {
    input: options.total,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: options.total,
  };
  if (options.fromProvider !== undefined) cost.totalFromProvider = options.fromProvider;
  return JSON.stringify({
    type: "message",
    timestamp: options.ts,
    message: {
      role: "assistant",
      provider: options.provider ?? "deepseek",
      model: options.model ?? "deepseek-flash",
      usage: {
        input: 1_000_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_000_000,
        cost,
      },
      timestamp: Date.parse(options.ts),
    },
  });
}

async function scan(lines: string[]) {
  const dir = await tempDir();
  await NodeFS.writeFile(NodePath.join(dir, "pi_s1.jsonl"), `${lines.join("\n")}\n`);
  return new PiCostScanner({ dirs: [dir] }).costsForSessions(["pi_s1"]);
}

test("DeepSeek peak windows are 01:00-04:00 and 06:00-10:00 UTC on weekdays", () => {
  // 2026-12-24 is a Thursday.
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T00:59:59Z")), true);
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T01:00:00Z")), false);
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T03:59:59Z")), false);
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T04:00:00Z")), true);
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T05:59:59Z")), true);
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T06:00:00Z")), false);
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T09:59:59Z")), false);
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-24T10:00:00Z")), true);
});

test("DeepSeek weekends and Chinese public holidays are off-peak all day", () => {
  // Saturday inside a peak clock window.
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-12-26T07:00:00Z")), true);
  // Thursday 2026-10-01 (National Day) inside a peak clock window.
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-10-01T02:00:00Z")), true);
  // Thursday 2026-10-08 is a normal workday again.
  assert.equal(isDeepSeekOffPeak(Date.parse("2026-10-08T02:00:00Z")), false);
});

test("Pi-calculated direct DeepSeek calls are halved off-peak", async () => {
  const offPeak = await scan([
    userLine("2026-12-24T10:30:00Z"),
    assistantLine({ total: 0.002, fromProvider: false, ts: "2026-12-24T11:00:00Z" }),
  ]);
  assert.equal(offPeak.pi_s1?.sessionUsd, 0.001);
  assert.equal(offPeak.pi_s1?.lastTurnUsd, 0.001);
  assert.equal(offPeak.pi_s1?.sessionEstimated, true);

  const peak = await scan([
    userLine("2026-12-24T06:30:00Z"),
    assistantLine({ total: 0.002, fromProvider: false, ts: "2026-12-24T07:00:00Z" }),
  ]);
  assert.equal(peak.pi_s1?.sessionUsd, 0.002);
});

test("provider-confirmed and third-party DeepSeek costs are not repriced", async () => {
  const providerConfirmed = await scan([
    userLine("2026-12-24T10:30:00Z"),
    assistantLine({ total: 0.002, fromProvider: true, ts: "2026-12-24T11:00:00Z" }),
  ]);
  assert.equal(providerConfirmed.pi_s1?.sessionUsd, 0.002);

  const openRouter = await scan([
    userLine("2026-12-24T10:30:00Z"),
    assistantLine({
      provider: "openrouter",
      model: "deepseek/deepseek-v4.1-flash",
      total: 0.002,
      fromProvider: false,
      ts: "2026-12-24T11:00:00Z",
    }),
  ]);
  assert.equal(openRouter.pi_s1?.sessionUsd, 0.002);
});
