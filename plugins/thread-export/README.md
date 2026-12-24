# bb-plugin-thread-export

**Thread Export** turns bb's already-rendered Markdown into a print-ready A4
PDF — one message, a text selection, or the currently displayed conversation
— without screenshots and without re-rendering Markdown.

## Surfaces

- **Message actions menu → "Export message as PDF"**: exports the whole
  message that was clicked, including parts currently scrolled out of view.
  Collapsed long user messages are expanded automatically for export, then
  restored.
- **Text selection menu → "Export selection as PDF"**: exports the selected
  assistant prose (keeps inline formatting, tables and code blocks that are
  part of the selection).
- **Open thread menu → "Export conversation as PDF"**: appears on the menu
  of the thread that is currently open and focused. Exports every rendered
  user/assistant message block in the displayed timeline, in order.

The action opens the system print dialog through a hidden same-page frame.
Pick **Save as PDF** (macOS: the PDF button in the print dialog) to get a
selectable-text PDF with syntax colors, tables, quotes, links and images.
Printing uses light theme tokens, A4 pages with margins, repeating table
headers, wrap-safe code blocks and page-break rules for headings, rows and
images. Cyrillic and other Unicode text work as normal document text.

## How it works

1. The plugin clones the rendered DOM of the message/selection/conversation
   from bb's timeline (`[data-message-column]`, markdown previews, code
   highlight spans, attachments).
2. It strips UI chrome (action rows, copy buttons, metadata, show-more
   toggles), clears collapsed-message clipping, and copies the app's own
   stylesheets into a hidden `about:srcdoc` iframe.
3. It adds print CSS (`@page A4`, light tokens, wraps, page breaks) and calls
   the iframe's `window.print()`. Nothing is generated on the server and no
   thread history is requested.

## Limitations (v0.1)

- Exports **what bb has already rendered in the browser**. It does not call
  `threads.timeline` or load older history; rows outside the mounted
  virtualization window and completed turns folded into **Completed turn**
  summary rows stay out of the PDF (the visible user messages and terminal
  answers are included).
- Collapsed **Show more** message bodies are expanded for export; collapsed
  timeline detail rows (reasoning, tool/work steps, turn summaries) are not.
- Generated agent/system/automation rows rendered as expandable timeline
  rows, and plugin directive cards without rendered Markdown, are not
  included in conversation export.
- The user bubble still keeps bb's 70% max width; wide tables/code are
  wrapped to the printed page width to avoid clipping.
- Requires the Desktop or browser app window where the timeline is rendered;
  a `Failed to ...` toast appears if the message is no longer on screen (for
  example while its inline editor is open).

## Develop

```sh
npm install
bb plugin build        # dist/server.js, dist/app.js
bb plugin install .    # register this directory in place
npm run typecheck
npm test               # vitest + jsdom: DOM cloning, print doc, registrations
```
