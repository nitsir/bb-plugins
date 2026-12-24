# Thread Export

Frontend-only bb plugin (`bb.app` + minimal `bb.server` entry required by the
manifest) that prints rendered conversation content to PDF through the
browser/Electron print pipeline.

- `app.ts` — registers one message action (with `experimental_item` for
  messages and `experimental_selectionItem` for highlighted assistant prose)
  and one thread action (menu of the currently open/focused thread).
- `lib/print-export.ts` — DOM cloning/sanitization, automatic expansion of
  collapsed long messages, stylesheet copying, A4 light print CSS, hidden
  iframe `window.print()` invocation.
- `server.ts` — no-op server entry (manifest requirement; no RPC, no CLI, no
  host worker).

No network requests, no extra thread-history loading, no server-side PDF
generation. See `README.md` for limitations (mounted/rendered content only,
collapsed turn summaries excluded).
