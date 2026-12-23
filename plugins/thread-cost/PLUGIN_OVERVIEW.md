# Thread Cost

Shows what the current bb conversation costs in Pi, without leaving it:

- a compact line directly above the message input —
  `Last turn: $0.0124 · Session: $0.0432 · 28 calls`
- the session total on sidebar thread rows (with row metadata enabled)

Amounts are Pi's own recorded `usage.cost.total` sums. Provider-confirmed
amounts show as `$0.0432`, calculated ones as `~$0.0432`, and `—` when Pi
recorded no cost. Works for threads running on other bb machines too: each
machine is scanned by its own host worker. No extra model calls, no external
services, and no repricing — free and local models are never guessed at.

Also available from the CLI: `bb thread-cost show <threadId> [--json]`.
