# bb-plugin-thread-cost

A [bb](https://github.com/get-bb/bb) plugin that shows the money cost of the
current conversation **inside** the conversation:

```
Last turn: $0.0124 · Session: $0.0432 · 28 calls
```

- a bare banner directly above the message input in Pi threads;
- the session total on sidebar rows too, when bb's *Organize → Rows →
  Metadata* is on (tooltip carries the full line).

Amounts use Pi's own recorded `message.usage.cost.total` — never repriced
from token counts or model price tables, with one exception: Pi-calculated
calls to the direct DeepSeek provider (`provider: deepseek`) are adjusted
for DeepSeek's peak/off-peak pricing (see below):

| Display | Meaning |
|---|---|
| `$0.0432` | provider-confirmed (`totalFromProvider: true`) |
| `~$0.0432` | calculated by Pi, or partly unrecorded |
| `$0.0000` | provider-confirmed zero (free model) |
| `—` | Pi recorded no cost data — not assumed free |

A total is marked approximate when any nonzero part of it was calculated, or
any call in it has no recorded cost. Threads on other providers render
nothing.

### DeepSeek off-peak pricing

DeepSeek's direct API bills **off-peak rates at half of peak rates**. Peak
hours are **01:00–04:00 and 06:00–10:00 UTC, Monday–Friday, excluding Chinese
public holidays**; all other hours are off-peak, including weekends and
Chinese public holidays in full.

Pi's model catalog carries only the peak DeepSeek rates, so Pi's calculated
cost for direct DeepSeek calls is the peak figure. The scanner applies the
half-price off-peak multiplier to those calls using the assistant message
timestamp. Provider-confirmed costs (`totalFromProvider: true`) and DeepSeek
models reached through other providers (e.g. OpenRouter) are left untouched.
Chinese public holidays for 2024–2027 are embedded from the State Council
schedules; later years use the UTC weekday windows until the table is
updated.

## How it works

```
app (banner / row badge)
  └─ keyed RPC `costs` { keys: [threadId…] }            lib/contract.ts
server
  ├─ thread → Pi sessions: `thread/identity` + `turn/started`
  │  events (`providerThreadId`), read incrementally by seq
  ├─ session aggregates:
  │    local machine  → PiCostScanner in-process        lib/pi-cost.ts
  │    remote machines → bb.host worker, read-only RPC  host.ts
  └─ per-thread tags `cost:<threadId>` invalidated by
     thread lifecycle / progress events (no polling)
```

- **Session files** are found in `~/.bb/plugins/provider-pi/bridge-data/sessions`,
  `~/.bb/pi-bridge-sessions`, `~/.pi/agent/sessions`, and — for host daemons
  serving another server — `~/.bb-machines/*/plugins/provider-pi/bridge-data/sessions`
  (plus the sibling `provider-pi` dir of the host worker's own data dir),
  deduplicated by real path (the symlink never double-counts). Bridge sessions
  resolve by file name (`pi_<uuid>.jsonl`); standalone Pi files by header
  session id.
- **Parsing is incremental**: each scanner keeps a byte offset per file and
  only aggregates appended, newline-terminated lines (a torn last line is
  held until completed). A file that shrinks is reparsed. Re-scans of a quiet
  session cost a `stat`.
- **Last turn** = model calls after the thread's most recent user message
  (a new user message resets it), summed over the session whose last user
  message is newest when a thread spans several session files (resume/edit).
- **Calls** counts assistant messages carrying a `usage` object, including
  Pi's internal retries of a failed generation (recorded with zero tokens
  and zero cost).
- **Refresh**: `thread.created/active/idle/failed` and the debounced
  `experimental_thread.events` progress signal invalidate the thread's RPC
  tag, so figures update during a running turn and settle at its end.
- **Remote machines**: the server asks each connected host only for session
  ids the local machine does not have, with a short timeout. The last known
  aggregate per session is kept in memory, so an offline machine shows its
  last figure instead of flickering to `—` (cold start: `—` until reachable).
- No data leaves the bb server/hosts, no LLM calls are made, no thread
  content enters the model context, and nothing is written to the
  transcripts.

## Install

Requires bb ≥ 0.52 (built against plugin SDK 0.6.255).

From this directory:

```sh
bb plugin install .        # builds and registers the plugin in place
bb plugin list             # thread-cost should be running
```

From a git remote (once published):

```sh
bb plugin install git:<url>
# or: bb plugin install <url>
```

The plugin is enabled immediately; look at any Pi thread. For sidebar badges,
turn on **Organize → Rows → Metadata** in the sidebar.

## Update

```sh
# local path install: rebuild + reload
bb plugin build
bb plugin reload thread-cost

# git/npm managed install:
bb plugin update thread-cost
```

## Remove

```sh
bb plugin disable thread-cost   # stop without deleting settings/data
bb plugin remove thread-cost    # uninstall (local path sources stay on disk)
```

## CLI

```sh
bb thread-cost show <threadId>            # Last turn: … · Session: … · N calls
bb thread-cost show <threadId> --json     # { threadId, cost | null }
```

## Develop

```sh
npm install
npm run typecheck
npm test            # aggregation, incremental parsing, formatting, RPC wiring
bb plugin build     # dist/server.js, dist/app.js, dist/host.js
bb plugin dev       # watch + reload (needs the plugin installed first)
```

Layout: `server.ts` (identity resolution, machine fan-out, invalidation,
CLI), `host.ts` (remote worker), `app.tsx` (banner + row badge),
`lib/contract.ts` (RPC schemas), `lib/pi-cost.ts` (incremental transcript
scanner), `lib/aggregate.ts` (per-thread combination rules),
`lib/format.ts` (display strings). Tests in `tests/`.

## Limitations

- **Pi only.** Other providers don't expose a comparable recorded cost
  through a public surface this plugin may use; their threads show nothing.
- **Live updates require the turn to progress.** Figures refresh on bb's
  thread-event signals (≤1/s per running thread, debounced 2 s) and at turn
  end; a session file changed outside a bb turn (e.g. standalone Pi CLI)
  appears on the next read past the RPC cache's freshness window.
- **Forks copy history.** A forked thread starts a new Pi session containing
  the copied backlog, so its session total includes pre-fork calls (they are
  part of its transcript). Summing sidebar badges over a fork pair therefore
  double-counts the shared backlog.
- **Tree branches are summed in file order.** Pi bridge transcripts observed
  on bb 0.52 are strictly linear (plus `context_edit` entries that replace a
  failed message, which carry no cost). If Pi ever writes abandoned branches
  into one file, they would be counted; following `parentId` chains is the
  fix if that appears.
- **Compaction** has no dedicated entry type in current bridge transcripts;
  if compaction ever bills a summary call into the same file, it is counted
  like any other assistant call after the preceding user message.
- **Offline remote hosts** show `—` on cold start until first reachable.
- **No per-message prices.** Only last-turn and session aggregates are
  exposed; bb has no public per-message cost surface for Pi.
