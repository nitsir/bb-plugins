// Combines per-session aggregates into the per-thread figure every surface
// shows. Pure functions so the rules are unit-testable without a bb server.
import type { SessionCost, ThreadCost } from "./contract";

/**
 * Sum a thread's Pi sessions. `sessionIds` is in identity order (oldest
 * first); `sessions` holds whatever the machines could read — a session with
 * no file on any reachable machine is absent and contributes nothing, which
 * the caller distinguishes via `foundAny` when it matters.
 *
 * The last turn is the still-open turn of the session whose last user
 * message is newest: a resumed or edited thread continues in a newer
 * session file, and the older file's trailing turn must not be added to it.
 */
export function aggregateThreadCost(
  sessionIds: readonly string[],
  sessions: Readonly<Record<string, SessionCost>>,
): ThreadCost & { foundAny: boolean } {
  let calls = 0;
  let sessionUsd = 0;
  let hasSessionCost = false;
  let sessionEstimated = false;
  let lastTurn: SessionCost | null = null;

  for (const id of sessionIds) {
    const session = sessions[id];
    if (!session) continue;
    calls += session.calls;
    if (session.sessionUsd !== null) {
      hasSessionCost = true;
      sessionUsd += session.sessionUsd;
    }
    if (session.sessionEstimated || session.sessionUnknownCost) {
      sessionEstimated = true;
    }
    if (
      session.lastUserAtMs !== null &&
      (lastTurn === null || session.lastUserAtMs >= (lastTurn.lastUserAtMs ?? -1))
    ) {
      lastTurn = session;
    }
  }

  return {
    foundAny: sessionIds.some((id) => sessions[id] !== undefined),
    sessionUsd: hasSessionCost ? sessionUsd : null,
    // An estimated/unknown flag on a total we could not price at all does
    // not make the remaining (null) total "approximate" — it stays absent.
    sessionEstimated: hasSessionCost && sessionEstimated,
    lastTurnUsd: lastTurn?.lastTurnUsd ?? null,
    lastTurnEstimated:
      lastTurn !== null &&
      lastTurn.lastTurnUsd !== null &&
      (lastTurn.lastTurnEstimated || lastTurn.lastTurnUnknownCost),
    calls,
  };
}
