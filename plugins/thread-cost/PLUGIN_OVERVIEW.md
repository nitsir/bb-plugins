# Thread Cost

Shows what the current bb conversation costs in Pi, without leaving it:

- a compact line directly above the message input —
  `Last turn: $0.0124 · Session: $0.0432 · 28 calls`
- the session total on sidebar thread rows (with row metadata enabled)

Amounts are Pi's own recorded `usage.cost.total` sums. Provider-confirmed
amounts show as `$0.0432`, calculated ones as `~$0.0432`, and `—` when Pi
recorded no cost. Pi-calculated direct DeepSeek calls get DeepSeek's
peak/off-peak multiplier (off-peak is half price; peak windows are 01:00–04:00
and 06:00–10:00 UTC on non-holiday weekdays). Works for threads running on
other bb machines too: each machine is scanned by its own host worker. No
extra model calls, no external services, and no repricing of free/local
models.

Also available from the CLI: `bb thread-cost show <threadId> [--json]`.
