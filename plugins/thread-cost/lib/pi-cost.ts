// Reads Pi session JSONL files on this machine and aggregates the money Pi
// recorded in `message.usage.cost.total`. Used both in the server process
// (the machine bb server runs on) and in the bb.host worker (every other
// machine), so one scanner instance per process keeps its parse state warm.
//
// Pi session files are append-only in practice: a fork or resume writes a
// new file, an in-place edit appends, and compaction (when the bridge does
// it) appends entries. The scanner therefore parses incrementally from a
// byte offset, holding back an incomplete trailing line. A file that shrinks
// underneath the offset is reparsed from the start.
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { SessionCost } from "./contract";
import {
  DEEPSEEK_PROVIDER_ID,
  deepSeekPriceMultiplier,
} from "./deepseek-pricing";

interface Agg {
  calls: number;
  usd: number;
  /** At least one call carried a usable cost.total. */
  hasCost: boolean;
  /** A nonzero cost whose total Pi did not confirm (`totalFromProvider`). */
  estimated: boolean;
  /** A call had no usable cost.total, so `usd` is a lower bound. */
  unknownCost: boolean;
}

function emptyAgg(): Agg {
  return { calls: 0, usd: 0, hasCost: false, estimated: false, unknownCost: false };
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

interface CallPricingContext {
  provider: string | null;
  /** When the request was made (Pi's assistant message timestamp). */
  timestampMs: number | null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function recordCall(
  agg: Agg,
  usage: Record<string, unknown>,
  context: CallPricingContext,
): void {
  agg.calls += 1;
  const cost = usage.cost;
  let total =
    typeof cost === "object" && cost !== null
      ? finiteNonNegative((cost as Record<string, unknown>).total)
      : finiteNonNegative(cost);
  if (total === null) {
    agg.unknownCost = true;
    return;
  }
  const calculatedByPi =
    typeof cost === "object" && cost !== null
      ? (cost as Record<string, unknown>).totalFromProvider !== true
      : true;
  if (
    calculatedByPi &&
    context.provider === DEEPSEEK_PROVIDER_ID &&
    total > 0
  ) {
    // Pi's catalog carries DeepSeek's peak rates; off-peak hours are half.
    total *= deepSeekPriceMultiplier(context.timestampMs);
  }
  agg.hasCost = true;
  agg.usd += total;
  if (total > 0 && calculatedByPi) {
    agg.estimated = true;
  }
}

/** Where Pi (the bridge and standalone Pi) keeps session transcripts. */
export function defaultPiSessionDirs(homeDir: string): string[] {
  return [
    NodePath.join(homeDir, ".bb", "plugins", "provider-pi", "bridge-data", "sessions"),
    NodePath.join(homeDir, ".bb", "pi-bridge-sessions"),
    NodePath.join(homeDir, ".pi", "agent", "sessions"),
  ];
}

/** How long a built session index may go stale before a miss rebuilds it. */
const INDEX_REBUILD_MS = 5_000;

/** Bridge session dirs of every remote-daemon data dir under ~/.bb-machines. */
async function machineSessionDirs(homeDir: string): Promise<string[]> {
  const root = NodePath.join(homeDir, ".bb-machines");
  let entries;
  try {
    entries = await NodeFS.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) =>
      NodePath.join(root, entry.name, "plugins", "provider-pi", "bridge-data", "sessions"),
    );
}

interface FileState {
  path: string;
  /**
   * Byte offset of the first not-yet-aggregated byte (the start of
   * `pending`). Bytes before it have been aggregated exactly once.
   */
  offset: number;
  /** Bytes of an incomplete trailing line, not yet aggregated. */
  pending: Buffer;
  session: Agg;
  turn: Agg;
  lastUserAtMs: number | null;
}

function freshState(path: string): FileState {
  return {
    path,
    offset: 0,
    pending: Buffer.alloc(0),
    session: emptyAgg(),
    turn: emptyAgg(),
    lastUserAtMs: null,
  };
}

/** Apply one parsed JSONL record to a file's running aggregates. */
export function applyRecord(state: FileState, record: unknown): void {
  if (typeof record !== "object" || record === null) return;
  const entry = record as Record<string, unknown>;
  const message =
    typeof entry.message === "object" && entry.message !== null
      ? (entry.message as Record<string, unknown>)
      : null;
  if (message === null) return;
  const role = message.role;
  if (role === "user") {
    // A new user task starts a new "last turn".
    state.turn = emptyAgg();
    const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    state.lastUserAtMs = Number.isNaN(ts) ? state.lastUserAtMs : ts;
    return;
  }
  if (role !== "assistant") return;
  const usage = message.usage;
  if (typeof usage !== "object" || usage === null) return;
  const usageRecord = usage as Record<string, unknown>;
  const context: CallPricingContext = {
    provider: typeof message.provider === "string" ? message.provider : null,
    timestampMs:
      parseTimestampMs(message.timestamp) ?? parseTimestampMs(entry.timestamp),
  };
  recordCall(state.session, usageRecord, context);
  recordCall(state.turn, usageRecord, context);
}

function toSessionCost(state: FileState): SessionCost {
  return {
    calls: state.session.calls,
    sessionUsd: state.session.hasCost ? state.session.usd : null,
    sessionEstimated: state.session.estimated,
    sessionUnknownCost: state.session.unknownCost,
    lastTurnUsd: state.turn.hasCost ? state.turn.usd : null,
    lastTurnEstimated: state.turn.estimated,
    lastTurnUnknownCost: state.turn.unknownCost,
    lastUserAtMs: state.lastUserAtMs,
  };
}

export interface PiCostScannerOptions {
  /** Override the session directories (tests, unusual installs). */
  dirs?: readonly string[];
  /** Additional directories searched after the defaults (host worker). */
  extraDirs?: readonly string[];
  homeDir?: string;
}

/**
 * Resolves Pi session ids to transcript files on this machine and returns
 * their cost aggregates, parsing only the bytes appended since the last look.
 * A session id is what bb records as a thread's `providerThreadId`:
 * `pi_<uuid>` for bridge sessions (also the file name), or a bare session
 * uuid for standalone Pi files (`<timestamp>_<uuid>.jsonl`, header `id`).
 */
export class PiCostScanner {
  private readonly states = new Map<string, FileState>();
  private index: Map<string, string> | null = null;
  private indexBuiltAtMs = 0;
  private readonly headerIds = new Map<string, { key: string; id: string | null }>();

  constructor(private readonly options: PiCostScannerOptions = {}) {}

  private async candidateDirs(): Promise<string[]> {
    const homeDir = this.options.homeDir ?? NodeOS.homedir();
    const wanted = [
      ...(this.options.dirs ?? defaultPiSessionDirs(homeDir)),
      // A bb host daemon serving another server keeps its data (and the Pi
      // bridge's transcripts) under ~/.bb-machines/<server machine>/ rather
      // than ~/.bb itself; the server's own machine uses ~/.bb (above).
      ...(this.options.dirs ? [] : await machineSessionDirs(homeDir)),
      ...(this.options.extraDirs ?? []),
    ];
    const seenReal = new Set<string>();
    const dirs: string[] = [];
    for (const dir of wanted) {
      try {
        const real = await NodeFS.realpath(dir);
        const stat = await NodeFS.stat(real);
        if (!stat.isDirectory() || seenReal.has(real)) continue;
        seenReal.add(real);
        dirs.push(dir);
      } catch {
        // Missing directory: Pi simply has no sessions there.
      }
    }
    return dirs;
  }

  /** Map of session id -> file path, built from one recursive listing. */
  private async buildIndex(): Promise<Map<string, string>> {
    const index = new Map<string, string>();
    const visible = new Set<string>();
    const claim = (key: string, path: string) => {
      if (key && !index.has(key)) index.set(key, path);
    };
    for (const dir of await this.candidateDirs()) {
      const files = await listJsonlFiles(dir);
      for (const file of files) {
        let real: string;
        try {
          real = await NodeFS.realpath(file);
        } catch {
          continue;
        }
        if (visible.has(real)) continue; // same file via a symlinked dir
        visible.add(real);
        const stem = NodePath.basename(file, ".jsonl");
        claim(stem, file);
        const tail = stem.slice(stem.lastIndexOf("_") + 1);
        if (tail !== stem) claim(tail, file);
        const headerId = await this.headerIdFor(file);
        if (headerId) claim(headerId, file);
      }
    }
    return index;
  }

  private async headerIdFor(path: string): Promise<string | null> {
    let key: string;
    try {
      const stat = await NodeFS.stat(path);
      key = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return null;
    }
    const cached = this.headerIds.get(path);
    if (cached?.key === key) return cached.id;
    let id: string | null = null;
    try {
      const handle = await NodeFS.open(path, "r");
      try {
        const buffer = Buffer.alloc(4096);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0] ?? "";
        const parsed: unknown = JSON.parse(firstLine);
        if (typeof parsed === "object" && parsed !== null) {
          const record = parsed as Record<string, unknown>;
          if (record.type === "session" && typeof record.id === "string") id = record.id;
        }
      } finally {
        await handle.close();
      }
    } catch {
      id = null;
    }
    this.headerIds.set(path, { key, id });
    return id;
  }

  private async resolve(sessionId: string): Promise<string | null> {
    // Cheap path first: bridge sessions are flat `<providerThreadId>.jsonl`.
    for (const dir of await this.candidateDirs()) {
      const direct = NodePath.join(dir, `${sessionId}.jsonl`);
      try {
        await NodeFS.stat(direct);
        return direct;
      } catch {
        // fall through to the index
      }
    }
    if (!this.index) {
      this.index = await this.buildIndex();
      this.indexBuiltAtMs = Date.now();
    }
    const hit = this.index.get(sessionId);
    if (hit) return hit;
    // A session created since the index was built: rebuild and retry, but
    // at most every few seconds — sessions belonging to other machines miss
    // here on every refresh and must not force a relisting each time. New
    // bridge sessions are still found immediately by the direct path above.
    if (Date.now() - this.indexBuiltAtMs < INDEX_REBUILD_MS) return null;
    this.index = await this.buildIndex();
    this.indexBuiltAtMs = Date.now();
    return this.index.get(sessionId) ?? null;
  }

  /** Aggregate one file, parsing only what was appended since last time. */
  private async costForFile(path: string): Promise<SessionCost | null> {
    let stat;
    try {
      stat = await NodeFS.stat(path);
    } catch {
      this.states.delete(path);
      return null;
    }
    let state = this.states.get(path);
    if (!state) {
      state = freshState(path);
      this.states.set(path, state);
    }
    if (stat.size < state.offset + state.pending.length) {
      // Rewritten or truncated below what we already consumed: nothing
      // already aggregated (including a held partial line) can be trusted.
      state = freshState(path);
      this.states.set(path, state);
    }
    const readFrom = state.offset + state.pending.length;
    if (stat.size > readFrom) {
      let chunk: Buffer;
      try {
        const handle = await NodeFS.open(path, "r");
        try {
          const length = stat.size - readFrom;
          chunk = Buffer.alloc(length);
          const { bytesRead } = await handle.read(chunk, 0, length, readFrom);
          chunk = chunk.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
      } catch {
        return null;
      }
      const data = Buffer.concat([state.pending, chunk]);
      const lastNl = data.lastIndexOf(0x0a);
      if (lastNl === -1) {
        state.pending = data;
      } else {
        const complete = data.subarray(0, lastNl + 1).toString("utf8");
        state.pending = Buffer.from(data.subarray(lastNl + 1));
        state.offset += lastNl + 1;
        for (const line of complete.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            applyRecord(state, JSON.parse(trimmed));
          } catch {
            // A malformed line (e.g. a torn write that later completes or is
            // overwritten) must not discard the rest of the file. Lines are
            // only consumed once terminated, so partial JSON never lands here
            // unless the writer itself wrote garbage.
          }
        }
      }
    }
    return toSessionCost(state);
  }

  /**
   * Costs for the sessions that exist on this machine, keyed by the requested
   * session id. Sessions with no file here are simply absent from the result.
   */
  async costsForSessions(sessionIds: readonly string[]): Promise<Record<string, SessionCost>> {
    const out: Record<string, SessionCost> = {};
    const unique = [...new Set(sessionIds)];
    // Resolve in parallel batches; files themselves are parsed independently.
    const resolved = await Promise.all(
      unique.map(async (id) => ({ id, path: await this.resolve(id) })),
    );
    await Promise.all(
      resolved.map(async ({ id, path }) => {
        if (!path) return;
        const cost = await this.costForFile(path);
        if (cost) out[id] = cost;
      }),
    );
    return out;
  }
}

async function listJsonlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await NodeFS.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = NodePath.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  };
  await walk(dir);
  return out;
}
