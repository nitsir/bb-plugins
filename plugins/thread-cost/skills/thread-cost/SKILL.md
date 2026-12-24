---
name: thread-cost
description: Show the Pi cost of a bb thread (last turn, session total, model calls). Use when asked what a conversation/turn cost, or to check recorded Pi usage for a thread id.
---

# Thread Cost

Read-only. Costs come from what Pi itself recorded in its session
transcripts (`message.usage.cost.total`). Direct DeepSeek calls calculated by
Pi are adjusted for DeepSeek's peak/off-peak pricing (off-peak is half price;
peak is 01:00–04:00 and 06:00–10:00 UTC on non-holiday weekdays); nothing
else is repriced or fetched.

- `bb thread-cost show <threadId>` — one thread, human-readable:
  `Last turn: $0.0124 · Session: $0.0432 · 28 calls`
  (`~` prefix = calculated, not provider-confirmed; `—` = no cost data recorded).
- `bb thread-cost show <threadId> --json` — `{ threadId, cost }` with
  `sessionUsd`, `sessionEstimated`, `lastTurnUsd`, `lastTurnEstimated`, `calls`
  (`null` amounts mean absent, never free).

Only `pi` threads have data; other providers and threads without a Pi session
identity yet report "no Pi cost data".
