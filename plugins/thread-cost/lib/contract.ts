// Shared wire contracts: the app reads `costs` (keyed by bb thread id) from
// the server, and the server asks each remote host worker for the Pi session
// aggregates it can read on its own machine.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** What every surface shows for one bb thread. `null` amounts mean "no cost
 * data was recorded" (rendered as `—`), never "free". */
export const threadCostSchema = z
  .object({
    /** Sum of `usage.cost.total` over all of the thread's Pi sessions. */
    sessionUsd: z.number().nullable(),
    /**
     * The session total is not fully provider-confirmed: a nonzero part was
     * calculated by Pi (`totalFromProvider` not true), or some call has no
     * recorded cost. Zero-cost calls never set this on their own.
     */
    sessionEstimated: z.boolean(),
    /** Sum over the model calls of the thread's last user turn. */
    lastTurnUsd: z.number().nullable(),
    lastTurnEstimated: z.boolean(),
    /** Model calls over the whole thread (all of its Pi sessions). */
    calls: z.number().int().nonnegative(),
  })
  .strict();
export type ThreadCost = z.infer<typeof threadCostSchema>;

/** One Pi session file's aggregates, as read on the machine that owns it. */
export const sessionCostSchema = z
  .object({
    calls: z.number().int().nonnegative(),
    sessionUsd: z.number().nullable(),
    sessionEstimated: z.boolean(),
    sessionUnknownCost: z.boolean(),
    lastTurnUsd: z.number().nullable(),
    lastTurnEstimated: z.boolean(),
    lastTurnUnknownCost: z.boolean(),
    /** Timestamp (ms) of the last user message in the session, if any. */
    lastUserAtMs: z.number().nullable(),
  })
  .strict();
export type SessionCost = z.infer<typeof sessionCostSchema>;

const threadId = z.string().min(1).max(200);
const sessionId = z.string().min(1).max(300);

/** App -> server. One row per requested bb thread id; `null` = nothing to
 * show (not a Pi thread, or no Pi session identity yet). */
export const rpcContract = defineRpcContract({
  costs: {
    input: z.object({ keys: z.array(threadId).max(200) }).strict(),
    output: z.record(z.string(), threadCostSchema.nullable()),
    keyTags: (key) => [`cost:${key}`],
  },
});

/** Server -> host worker (bb.host) on a remote machine. Read-only. */
export const hostContract = defineRpcContract({
  piCosts: {
    experimental_retryable: true,
    input: z.object({ sessionIds: z.array(sessionId).max(500) }).strict(),
    output: z
      .object({ sessions: z.record(z.string(), sessionCostSchema) })
      .strict(),
  },
});
