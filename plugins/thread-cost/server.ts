// Thread Cost — shows what a bb thread's Pi sessions cost, in the composer
// banner and on sidebar rows, without leaving the conversation.
//
// The server resolves each bb thread to its Pi sessions through the thread's
// `thread/identity` / `turn/started` events (`providerThreadId` — for bridge
// sessions that is also the transcript file name), then asks the machine that
// owns each session for its aggregates: this process scans the server's own
// machine, and the `bb.host` worker scans every other machine. Session files
// are parsed incrementally, so refreshes after a turn only read appended
// bytes. Thread lifecycle events invalidate the per-thread RPC tag instead
// of any polling.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  hostContract,
  rpcContract,
  type SessionCost,
  type ThreadCost,
} from "./lib/contract";
import { aggregateThreadCost } from "./lib/aggregate";
import { formatBannerText } from "./lib/format";
import { PiCostScanner } from "./lib/pi-cost";

type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

const PI_PROVIDER_ID = "pi";
const IDENTITY_EVENT_TYPES = ["thread/identity", "turn/started"] as const;
const EVENT_PAGE_SIZE = 100;
const IDENTITY_READ_CONCURRENCY = 8;
const MACHINES_CACHE_MS = 15_000;
/** A remote scan normally answers from warm parse state in milliseconds;
 * this only bounds a wedged or unreachable daemon. */
const REMOTE_SCAN_TIMEOUT_MS = 8_000;
/** Mid-turn refreshes are debounced: `experimental_thread.events` already
 * fires at most once a second per thread. */
const REFRESH_DEBOUNCE_MS = 2_000;
/** Host lifecycle phases with no machine behind them any more. */
const GONE_HOST_PHASES = new Set(["destroyed", "removing"]);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface IdentityState {
  afterSeq: number;
  /** Thread `updatedAt` when its events were last read; -1 before any read. */
  updatedAt: number;
  sessionIds: string[];
}

/**
 * Maps bb threads to the Pi session ids behind them, incrementally: identity
 * events are read once per thread and then only for new events (the same
 * approach bb-usage-page uses). In memory only — a restart re-reads the few
 * small identity events per thread on first use.
 */
class ThreadIdentities {
  private readonly states = new Map<string, IdentityState>();

  constructor(
    private readonly bb: BbPluginApi,
    private readonly log: (message: string) => void,
  ) {}

  async forThreads(threads: readonly Thread[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    await runConcurrent(threads, IDENTITY_READ_CONCURRENCY, async (thread) => {
      out.set(thread.id, await this.read(thread));
    });
    return out;
  }

  private async read(thread: Thread): Promise<string[]> {
    let state = this.states.get(thread.id);
    if (!state) {
      state = { afterSeq: 0, updatedAt: -1, sessionIds: [] };
      this.states.set(thread.id, state);
    }
    if (state.updatedAt === thread.updatedAt && thread.status !== "active") {
      return state.sessionIds;
    }
    try {
      for (;;) {
        const page = await this.bb.sdk.threads.events.list({
          threadId: thread.id,
          afterSeq: String(state.afterSeq),
          limit: String(EVENT_PAGE_SIZE),
          types: IDENTITY_EVENT_TYPES,
        });
        const previousSeq = state.afterSeq;
        for (const event of page) {
          const providerThreadId = (event.data as Record<string, unknown>).providerThreadId;
          if (
            typeof providerThreadId === "string" &&
            providerThreadId.length > 0 &&
            !state.sessionIds.includes(providerThreadId)
          ) {
            state.sessionIds.push(providerThreadId);
          }
          state.afterSeq = Math.max(state.afterSeq, event.seq);
        }
        if (page.length < EVENT_PAGE_SIZE || state.afterSeq === previousSeq) break;
      }
      state.updatedAt = thread.updatedAt;
    } catch (error) {
      // Keep known identities; unread events are retried on the next read.
      this.log(`thread identity lookup failed for ${thread.id}: ${errorText(error)}`);
    }
    return state.sessionIds;
  }
}

async function runConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners = Array.from(
    { length: Math.min(Math.max(concurrency, 1), items.length) },
    async () => {
      while (next < items.length) await worker(items[next++]!);
    },
  );
  await Promise.all(runners);
}

interface Machine {
  id: string;
  local: boolean;
  connected: boolean;
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");
  const log = (message: string) => bb.log.warn(message);
  const scanner = new PiCostScanner();
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  const identities = new ThreadIdentities(bb, log);
  /** Last aggregate seen per session, so an offline remote machine keeps
   * showing its last known figure instead of flickering to `—`. */
  const lastGood = new Map<string, SessionCost>();

  let primaryHostIdPromise: Promise<string | null> | null = null;
  let machinesCache: { atMs: number; machines: Machine[] } | null = null;

  async function primaryHostId(): Promise<string | null> {
    primaryHostIdPromise ??= bb.sdk.system
      .config()
      .then((config) => config.primaryHostId)
      .catch(() => {
        primaryHostIdPromise = null;
        return null;
      });
    return primaryHostIdPromise;
  }

  async function listMachines(): Promise<Machine[]> {
    if (machinesCache && Date.now() - machinesCache.atMs < MACHINES_CACHE_MS) {
      return machinesCache.machines;
    }
    const localId = await primaryHostId();
    let hosts: Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>> = [];
    try {
      hosts = await bb.sdk.hosts.list();
    } catch (error) {
      log(`machine list unavailable: ${errorText(error)}`);
    }
    const machines: Machine[] = [
      { id: localId ?? "local", local: true, connected: true },
      ...hosts
        .filter((host) => host.id !== localId && !GONE_HOST_PHASES.has(host.lifecycle.phase))
        .map((host) => ({
          id: host.id,
          local: false,
          connected: host.status === "connected",
        })),
    ];
    machinesCache = { atMs: Date.now(), machines };
    return machines;
  }

  /** Aggregates for the given sessions from whichever machines own them. */
  async function scanSessions(sessionIds: readonly string[]): Promise<Record<string, SessionCost>> {
    const found: Record<string, SessionCost> = {};
    const missing = new Set(sessionIds);
    if (missing.size === 0) return found;

    const take = (sessions: Record<string, SessionCost>) => {
      for (const [id, cost] of Object.entries(sessions)) {
        found[id] = cost;
        missing.delete(id);
        lastGood.set(id, cost);
      }
    };

    try {
      take(await scanner.costsForSessions([...missing]));
    } catch (error) {
      log(`local Pi session scan failed: ${errorText(error)}`);
    }

    if (missing.size > 0) {
      const machines = await listMachines();
      await Promise.all(
        machines
          .filter((machine) => !machine.local && machine.connected)
          .map(async (machine) => {
            if (missing.size === 0) return;
            try {
              const result = await hostClient.call(
                "piCosts",
                { sessionIds: [...missing] },
                { hostId: machine.id, timeoutMs: REMOTE_SCAN_TIMEOUT_MS },
              );
              take(result.sessions);
            } catch (error) {
              log(`Pi session scan on ${machine.id} failed: ${errorText(error)}`);
            }
          }),
      );
    }

    for (const id of missing) {
      const cached = lastGood.get(id);
      if (cached) found[id] = cached;
    }
    return found;
  }

  async function threadsById(threadIds: readonly string[]): Promise<Map<string, Thread>> {
    const byId = new Map<string, Thread>();
    for (const archived of [false, true]) {
      try {
        const page = await bb.sdk.threads.list({
          threadIds,
          archived,
          includeHidden: true,
          limit: Math.max(threadIds.length, 1),
        });
        for (const thread of page) {
          if (thread.deletedAt === null && !byId.has(thread.id)) byId.set(thread.id, thread);
        }
      } catch (error) {
        log(`thread list failed: ${errorText(error)}`);
      }
    }
    return byId;
  }

  async function getCosts(keys: readonly string[]) {
    const unique = [...new Set(keys)];
    const out: Record<string, ThreadCost | null> = {};
    for (const key of unique) out[key] = null;
    if (unique.length === 0) return out;

    const threads = await threadsById(unique);
    const piThreads = [...threads.values()].filter((thread) => thread.providerId === PI_PROVIDER_ID);
    if (piThreads.length === 0) return out;

    const byThread = await identities.forThreads(piThreads);
    const allSessionIds = piThreads.flatMap((thread) => byThread.get(thread.id) ?? []);
    const sessions = await scanSessions(allSessionIds);

    for (const thread of piThreads) {
      const sessionIds = byThread.get(thread.id) ?? [];
      if (sessionIds.length === 0) continue;
      const { foundAny, ...cost } = aggregateThreadCost(sessionIds, sessions);
      void foundAny;
      // A Pi thread whose session no reachable machine can read yet still
      // gets a row (rendered `—`): identity is known, cost is not.
      out[thread.id] = cost;
    }
    return out;
  }

  bb.rpc.register(rpcContract, {
    costs: ({ keys }) => getCosts(keys),
  });

  // Refresh the affected thread's readers when its turn progresses or ends;
  // the re-reads are incremental on every layer (identity events, session
  // files), so this stays cheap enough to fire during a turn.
  const pendingRefreshes = new Map<string, ReturnType<typeof setTimeout>>();
  const invalidate = (threadId: string) =>
    bb.rpc.experimental_invalidate([`cost:${threadId}`]);
  const scheduleRefresh = (threadId: string) => {
    const pending = pendingRefreshes.get(threadId);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      pendingRefreshes.delete(threadId);
      invalidate(threadId);
    }, REFRESH_DEBOUNCE_MS);
    timer.unref?.();
    pendingRefreshes.set(threadId, timer);
  };
  bb.events.on("thread.created", ({ thread }) => invalidate(thread.id));
  bb.events.on("thread.active", ({ thread }) => scheduleRefresh(thread.id));
  bb.events.on("thread.idle", ({ thread }) => invalidate(thread.id));
  bb.events.on("thread.failed", ({ thread }) => invalidate(thread.id));
  bb.events.on("experimental_thread.events", ({ thread }) => scheduleRefresh(thread.id));
  bb.events.on("experimental_host.deleted", () => {
    machinesCache = null;
  });
  bb.onDispose(() => {
    for (const timer of pendingRefreshes.values()) clearTimeout(timer);
    pendingRefreshes.clear();
  });

  const usage = [
    "Usage:",
    "  bb thread-cost show <threadId> [--json]",
  ].join("\n");
  bb.cli.register({
    name: "thread-cost",
    summary: "Show the Pi cost of a bb thread (last turn, session total, calls)",
    commands: [
      { name: "show", summary: "Show one thread's cost", usage: "bb thread-cost show <threadId> [--json]" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const args = argv.filter((arg) => arg !== "--json");
      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value) : text,
      });
      if (args[0] === "show" && args.length === 2) {
        const threadId = args[1]!;
        const cost = (await getCosts([threadId]))[threadId] ?? null;
        return reply(
          { threadId, cost },
          cost
            ? `${threadId}: ${formatBannerText(cost)}`
            : `${threadId}: no Pi cost data (not a Pi thread, or no session identity yet)`,
        );
      }
      if (args[0] === undefined || args[0] === "help" || args[0] === "--help") {
        return { exitCode: 0, stdout: usage };
      }
      return { exitCode: 1, stderr: usage };
    },
  });
}
