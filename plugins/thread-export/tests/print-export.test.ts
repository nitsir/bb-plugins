// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildConversationPrintHtml,
  buildMessagePrintHtml,
  buildPrintDocument,
  buildSelectionPrintHtml,
  captureSelectionHtml,
} from "../lib/print-export";

function addShowMoreBehavior(column: HTMLElement): void {
  const button = column.querySelector<HTMLButtonElement>(
    'button[aria-expanded="false"]',
  );
  const clipped = column.querySelector<HTMLElement>(
    "[data-image-gallery-clipped]",
  );
  if (button === null || clipped === null) return;
  button.addEventListener("click", () => {
    const expanded = button.getAttribute("aria-expanded") === "true";
    const next = !expanded;
    button.setAttribute("aria-expanded", String(next));
    button.textContent = next ? "Show less" : "Show more";
    clipped.classList.toggle("max-h-[15lh]", !next);
    clipped.classList.toggle("overflow-y-hidden", !next);
    clipped.style.removeProperty("mask-image");
    if (next) clipped.removeAttribute("data-image-gallery-clipped");
    else clipped.setAttribute("data-image-gallery-clipped", "");
  });
}

function messageFixture(options: {
  id: string;
  role: "user" | "assistant";
  text: string;
}): HTMLElement {
  const row = document.createElement("div");
  row.setAttribute("data-timeline-row-id", options.id);
  const column = document.createElement("div");
  if (options.role === "user") {
    column.className = "w-full";
    column.setAttribute("data-message-column", "");
  } else {
    column.className = "group/message w-full text-sm font-normal leading-relaxed px-2";
    column.setAttribute("data-message-column", "assistant");
  }
  const clipped = document.createElement("div");
  clipped.setAttribute("data-image-gallery-clipped", "");
  clipped.className = "break-words overflow-x-auto max-h-[15lh] overflow-y-hidden";
  clipped.style.maskImage = "linear-gradient(to bottom, black, transparent)";
  const prose = document.createElement("div");
  prose.setAttribute("data-markdown-preview", "");
  prose.innerHTML = `<h1>Привет</h1><p>${options.text}</p><table><thead><tr><th>Ключ</th><th>Значение</th></tr></thead><tbody><tr><td>а</td><td>б</td></tr></tbody></table><div><div data-clipboard-ignore="" class="flex items-center justify-between"><span>ts</span><div><button type="button">Copy code</button></div></div><pre class="bb-code-highlight"><code><span class="sh__line">const x = 1;</span></code></pre></div>`;
  clipped.appendChild(prose);
  column.appendChild(clipped);
  const toggleWrap = document.createElement("div");
  toggleWrap.className = "mt-1 flex justify-end";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  toggle.textContent = "Show more";
  toggleWrap.appendChild(toggle);
  column.appendChild(toggleWrap);
  const actions = document.createElement("div");
  actions.className = "relative w-full";
  actions.innerHTML =
    '<div><div><button type="button" aria-label="Message actions">menu</button><div data-message-metadata="">12:00</div></div></div>';
  column.appendChild(actions);
  row.appendChild(column);
  addShowMoreBehavior(column);
  return row;
}

beforeEach(() => {
  document.head.innerHTML =
    '<style>:root, .light { --foreground: oklch(0.3211 0 0); --font-sans: Inter, sans-serif; } .dark { --foreground: #fff; }</style>';
  document.body.innerHTML = "";
});

afterEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

describe("print export document", () => {
  it("includes light theme styles and A4 print rules", () => {
    const html = buildPrintDocument({
      title: "Test <title>",
      bodyHtml: '<div data-thread-export-root="">Тест</div>',
    });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain('<html lang="en" class="light">');
    expect(html).toContain("size: A4");
    expect(html).toContain(":root, .light");
    expect(html).toContain("break-inside");
    expect(html).toContain("Test &lt;title&gt;");
  });

  it("keeps cyrillic markdown markup, expands a long message, and removes chrome", async () => {
    document.body.appendChild(
      messageFixture({
        id: "msg-1",
        role: "assistant",
        text: "Ответ с кириллицей",
      }),
    );
    const html = await buildMessagePrintHtml({
      messageId: "msg-1",
      role: "assistant",
    });
    expect(html).toContain("Привет");
    expect(html).toContain("Ответ с кириллицей");
    expect(html).toContain("<table");
    expect(html).toContain("const x = 1;");
    const bodyHtml = html.slice(html.indexOf("<body>"));
    expect(bodyHtml).toContain('data-message-column="assistant"');
    expect(bodyHtml).not.toContain("Show more");
    expect(bodyHtml).not.toContain("Show less");
    expect(bodyHtml).not.toContain("Copy code");
    expect(bodyHtml).not.toContain("Message actions");
    expect(bodyHtml).not.toContain("<button");
    expect(bodyHtml).not.toContain("data-image-gallery-clipped");
    expect(bodyHtml).not.toContain("max-h-[15lh]");
    expect(bodyHtml).not.toContain("overflow-y-hidden");
    expect(bodyHtml).not.toContain("mask-image");
    expect(bodyHtml).not.toContain("12:00");

    const toggle = document.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    );
    expect(toggle?.textContent).toBe("Show more");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(
      document.querySelector("[data-message-column] [data-image-gallery-clipped]"),
    ).not.toBeNull();
    expect(
      document.querySelector('[aria-label="Message actions"]'),
    ).not.toBeNull();
  });

  it("exports all currently rendered messages and restores expansion state", async () => {
    const window = document.createElement("div");
    window.setAttribute("data-thread-window", "");
    window.appendChild(
      messageFixture({ id: "user-1", role: "user", text: "Вопрос" }),
    );
    window.appendChild(
      messageFixture({ id: "assistant-1", role: "assistant", text: "Ответ" }),
    );
    document.body.appendChild(window);
    const html = await buildConversationPrintHtml({ root: window });
    expect(html).toContain("Вопрос");
    expect(html).toContain("Ответ");
    const bodyHtml = html.slice(html.indexOf("<body>"));
    expect(bodyHtml.match(/data-thread-export-message=/gu)).toHaveLength(2);
    expect(bodyHtml).not.toContain("Show more");
    expect(bodyHtml).not.toContain("Message actions");
    expect(bodyHtml).not.toContain("<button");
    for (const toggle of document.querySelectorAll<HTMLButtonElement>(
      "button[aria-expanded]",
    )) {
      expect(toggle.textContent).toBe("Show more");
    }
  });

  it("captures a selection and builds selectable print HTML", () => {
    const paragraph = document.createElement("p");
    paragraph.innerHTML = "<strong>Выделенный</strong> фрагмент";
    document.body.appendChild(paragraph);
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const selectedText = selection?.toString() ?? "";
    const fragment = captureSelectionHtml(selectedText);
    expect(fragment).toContain("<strong>Выделенный</strong>");
    expect(captureSelectionHtml("другой текст")).toBeNull();
    const html = buildSelectionPrintHtml({
      text: selectedText,
      html: fragment,
    });
    expect(html).toContain("<strong>Выделенный</strong>");
    expect(html).toContain("data-thread-export-role=\"selection\"");
    selection?.removeAllRanges();

    const fallback = buildSelectionPrintHtml({
      text: "<script>alert(1)</script>",
      html: null,
    });
    expect(fallback).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(fallback).not.toContain("<script>alert(1)</script>");
  });
});
