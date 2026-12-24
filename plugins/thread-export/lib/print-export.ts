const SHOW_MORE_TEXT = "show more";
const SHOW_LESS_TEXT = "show less";

const PRINT_CSS = `
@page { size: A4; margin: 14mm 13mm 14mm 13mm; }
html, html.light { background: #fff !important; color-scheme: light !important; }
body {
  margin: 0 !important;
  padding: 0 !important;
  background: #fff !important;
  color: var(--foreground, oklch(0.3211 0 0)) !important;
  font-family: var(--font-sans, "Inter Variable", Inter, sans-serif) !important;
  overflow: visible !important;
  -webkit-print-color-adjust: exact !important;
  print-color-adjust: exact !important;
}
[data-thread-export-root] {
  width: 100%;
  max-width: none;
  margin: 0;
  padding: 0;
  color: var(--foreground, oklch(0.3211 0 0));
  font-family: var(--font-sans, "Inter Variable", Inter, sans-serif);
  font-size: 14px;
  line-height: 1.55;
  -webkit-print-color-adjust: exact !important;
  print-color-adjust: exact !important;
}
[data-thread-export-root] [data-thread-export-message] { margin: 0 0 16px; }
[data-thread-export-root] [data-thread-export-message]:last-child { margin-bottom: 0; }
[data-thread-export-root] [data-thread-export-message] [data-message-column] { width: 100% !important; max-width: 100% !important; }
[data-thread-export-root] [data-message-column] .overflow-x-auto { overflow: visible !important; }
[data-thread-export-root] [data-image-gallery-clipped],
[data-thread-export-root] .max-h-\\[15lh\\] {
  max-height: none !important;
  overflow: visible !important;
  mask-image: none !important;
  -webkit-mask-image: none !important;
}
[data-thread-export-root] [data-markdown-preview] { max-width: none !important; overflow: visible !important; }
[data-thread-export-root] [data-wide-block] {
  display: block !important;
  width: auto !important;
  max-width: 100% !important;
  min-width: 0 !important;
  margin-left: 0 !important;
  margin-right: 0 !important;
  overflow: visible !important;
}
[data-thread-export-root] [data-wide-block] > div {
  width: auto !important;
  max-width: 100% !important;
  min-width: 0 !important;
  margin-left: 0 !important;
  margin-right: 0 !important;
  overflow: visible !important;
}
[data-thread-export-root] [data-wide-block] svg { max-width: 100% !important; height: auto !important; }
[data-thread-export-root] table { max-width: 100% !important; }
[data-thread-export-root] th,
[data-thread-export-root] td { overflow-wrap: anywhere; word-break: break-word; }
[data-thread-export-root] thead { display: table-header-group; }
[data-thread-export-root] tr { break-inside: avoid; page-break-inside: avoid; }
[data-thread-export-root] pre {
  max-width: 100% !important;
  overflow: visible !important;
  white-space: pre-wrap !important;
  overflow-wrap: anywhere !important;
  word-break: break-word !important;
  break-inside: auto !important;
  page-break-inside: auto !important;
}
[data-thread-export-root] pre code { white-space: pre-wrap !important; }
[data-thread-export-root] .bb-code-highlight .sh__line {
  max-width: 100% !important;
  white-space: pre-wrap !important;
  overflow-wrap: anywhere !important;
  word-break: break-word !important;
}
[data-thread-export-root] img {
  max-width: 100% !important;
  height: auto !important;
  max-height: 190mm !important;
  object-fit: contain !important;
  break-inside: avoid !important;
  page-break-inside: avoid !important;
}
[data-thread-export-root] h1,
[data-thread-export-root] h2,
[data-thread-export-root] h3,
[data-thread-export-root] h4,
[data-thread-export-root] h5,
[data-thread-export-root] h6 {
  break-after: avoid-page !important;
  page-break-after: avoid !important;
  break-inside: avoid !important;
}
[data-thread-export-root] p,
[data-thread-export-root] li { orphans: 3; widows: 3; }
[data-thread-export-root] figure,
[data-thread-export-root] [data-markdown-image],
[data-thread-export-root] [data-markdown-image-fallback] {
  break-inside: avoid !important;
  page-break-inside: avoid !important;
}
[data-thread-export-root] a { overflow-wrap: anywhere; }
[data-thread-export-root] button,
[data-thread-export-root] [aria-label="Message actions"],
[data-thread-export-root] [data-message-metadata],
[data-thread-export-root] [data-message-action-metadata] { display: none !important; }
[data-thread-export-root] .opacity-40 { opacity: 1 !important; }
`;

interface ScrollPosition {
  element: HTMLElement;
  top: number;
  left: number;
}

interface ScrollSnapshot {
  elements: ScrollPosition[];
  windowX: number;
  windowY: number;
}

function ownerView(doc: Document): Window {
  return doc.defaultView ?? window;
}

function computedStyle(element: Element): CSSStyleDeclaration | null {
  return element.ownerDocument.defaultView?.getComputedStyle(element) ?? null;
}

function isElementVisible(element: Element): boolean {
  if (!element.isConnected) return false;
  const view = element.ownerDocument.defaultView;
  if (!view) return true;
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute("hidden") || node.hasAttribute("inert")) return false;
    if (node.getAttribute("aria-hidden") === "true") return false;
    const style = view.getComputedStyle(node);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
  }
  return true;
}

export function findActiveThreadWindow(doc: Document = document): HTMLElement | null {
  const windows = Array.from(
    doc.querySelectorAll<HTMLElement>("[data-thread-window]"),
  ).filter(isElementVisible);
  if (windows.length === 0) return null;
  const focused = windows.find(
    (win) =>
      win.closest("[data-split-pane-id]")?.getAttribute("data-focused") ===
      "true",
  );
  if (focused) return focused;
  const containingActive = windows.find((win) => win.contains(doc.activeElement));
  if (containingActive) return containingActive;
  return (
    windows.find((win) => win.querySelector("[data-message-column]") !== null) ??
    windows[0] ??
    null
  );
}

export function findMessageRow(
  doc: Document,
  messageId: string,
): HTMLElement | null {
  const matches = Array.from(
    doc.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
  ).filter((row) => row.getAttribute("data-timeline-row-id") === messageId);
  if (matches.length === 0) return null;
  const focused = matches.find(
    (row) =>
      row.closest("[data-split-pane-id]")?.getAttribute("data-focused") ===
      "true",
  );
  return focused ?? matches.find(isElementVisible) ?? matches[0] ?? null;
}

function toggleButtonText(button: HTMLButtonElement): string {
  return (button.textContent ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
}

function findMessageOverflowButtons(
  column: HTMLElement,
  expanded: boolean,
): HTMLButtonElement[] {
  const expected = expanded ? SHOW_LESS_TEXT : SHOW_MORE_TEXT;
  return Array.from(
    column.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
  ).filter((button) => {
    if (toggleButtonText(button) !== expected) return false;
    const parent = button.parentElement;
    return parent !== null && parent.classList.contains("justify-end");
  });
}

function nextFrame(view: Window): Promise<void> {
  return new Promise((resolve) => {
    if (typeof view.requestAnimationFrame === "function") {
      view.requestAnimationFrame(() => resolve());
    } else {
      view.setTimeout(resolve, 0);
    }
  });
}

function waitForCondition(
  view: Window,
  predicate: () => boolean,
  timeoutMs: number,
): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      view.clearInterval(interval);
      view.clearTimeout(timeout);
      resolve();
    };
    const interval = view.setInterval(() => {
      if (predicate()) finish();
    }, 16);
    const timeout = view.setTimeout(finish, timeoutMs);
  });
}

function captureScrollPositions(
  root: HTMLElement,
  targets: readonly HTMLElement[],
): ScrollSnapshot {
  const doc = root.ownerDocument;
  const view = ownerView(doc);
  const scrollers = new Set<HTMLElement>();
  for (const target of targets) {
    for (
      let node = target.parentElement;
      node && node !== doc.body && node !== doc.documentElement;
      node = node.parentElement
    ) {
      const style = computedStyle(node);
      if (
        node.scrollTop !== 0 ||
        node.scrollLeft !== 0 ||
        /(auto|scroll|overlay)/u.test(style?.overflowY ?? "") ||
        /(auto|scroll|overlay)/u.test(style?.overflowX ?? "")
      ) {
        scrollers.add(node);
      }
    }
  }
  scrollers.add(root);
  return {
    elements: Array.from(scrollers).map((element) => ({
      element,
      top: element.scrollTop,
      left: element.scrollLeft,
    })),
    windowX: view.scrollX,
    windowY: view.scrollY,
  };
}

function restoreScrollPositions(
  snapshot: ScrollSnapshot,
  view: Window,
): void {
  for (const { element, top, left } of snapshot.elements) {
    if (!element.isConnected) continue;
    element.scrollTop = top;
    element.scrollLeft = left;
  }
  if (
    (snapshot.windowX !== 0 || snapshot.windowY !== 0) &&
    typeof view.scrollTo === "function"
  ) {
    try {
      view.scrollTo(snapshot.windowX, snapshot.windowY);
    } catch {
      // jsdom does not implement scrolling.
    }
  }
}

async function expandOverflowInColumns(
  columns: readonly HTMLElement[],
): Promise<() => void> {
  const clickedColumns: HTMLElement[] = [];
  for (const column of columns) {
    const buttons = findMessageOverflowButtons(column, false);
    if (buttons.length === 0) continue;
    clickedColumns.push(column);
    for (const button of buttons) button.click();
  }
  if (clickedColumns.length > 0) {
    const view = ownerView(columns[0]!.ownerDocument);
    await waitForCondition(
      view,
      () =>
        clickedColumns.every(
          (column) => findMessageOverflowButtons(column, false).length === 0,
        ),
      2000,
    );
  }
  return () => {
    for (const column of clickedColumns) {
      if (!column.isConnected) continue;
      for (const button of findMessageOverflowButtons(column, true)) {
        button.click();
      }
    }
  };
}

function isMeaningfulChromeSibling(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? "").trim().length > 0;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as Element;
  if (
    element.matches(
      "[data-message-metadata], [data-message-action-metadata], [hidden], script, style",
    )
  ) {
    return false;
  }
  if ((element.textContent ?? "").trim().length > 0) return true;
  return (
    element.querySelector(
      "img, video, canvas, iframe, pre, table, [data-markdown-preview]",
    ) !== null
  );
}

function removeMessageActionChrome(root: HTMLElement): void {
  const triggers = Array.from(
    root.querySelectorAll<HTMLElement>('[aria-label="Message actions"]'),
  );
  for (const trigger of triggers) {
    if (!root.contains(trigger)) continue;
    let node: Element = trigger;
    let parent = node.parentElement;
    while (parent !== null && parent !== root) {
      const siblings = Array.from(parent.childNodes).filter(
        (child) => child !== node,
      );
      if (siblings.some(isMeaningfulChromeSibling)) break;
      node = parent;
      parent = node.parentElement;
    }
    node.remove();
  }
}

function convertButtonsToBlocks(root: HTMLElement): void {
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>("button"));
  for (const button of buttons) {
    if (!root.contains(button)) continue;
    const replacement = root.ownerDocument.createElement("div");
    for (const attribute of Array.from(button.attributes)) {
      if (
        attribute.name === "type" ||
        attribute.name === "disabled" ||
        attribute.name === "tabindex" ||
        attribute.name === "aria-expanded" ||
        attribute.name === "aria-pressed" ||
        attribute.name === "data-state" ||
        attribute.name === "data-no-sidebar-swipe"
      ) {
        continue;
      }
      replacement.setAttribute(attribute.name, attribute.value);
    }
    while (button.firstChild) {
      replacement.appendChild(button.firstChild);
    }
    button.replaceWith(replacement);
  }
}

function clearCollapsedPresentation(root: HTMLElement): void {
  const elements: Element[] = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const element of elements) {
    element.classList.remove("max-h-[15lh]", "overflow-y-hidden", "opacity-40");
    element.removeAttribute("data-image-gallery-clipped");
    const style = (element as HTMLElement).style;
    if (style) {
      style.removeProperty("mask-image");
      style.removeProperty("-webkit-mask-image");
      if (element.getAttribute("style") === "") element.removeAttribute("style");
    }
    if (element.tagName === "IMG") {
      element.setAttribute("loading", "eager");
      element.removeAttribute("decoding");
    }
  }
}

function sanitizeClonedContent(root: HTMLElement): void {
  for (const element of Array.from(
    root.querySelectorAll(
      "script, style, link, meta, noscript, template, iframe, object, embed, canvas, audio, video",
    ),
  )) {
    element.remove();
  }
  for (const element of Array.from(
    root.querySelectorAll(
      "[data-message-metadata], [data-message-action-metadata], [aria-label=\"Message metadata\"]",
    ),
  )) {
    element.remove();
  }
  for (const ignore of Array.from(
    root.querySelectorAll<HTMLElement>("[data-clipboard-ignore]"),
  )) {
    if (ignore.closest("[data-contested-message-directive]") !== null) {
      ignore.remove();
      continue;
    }
    for (const control of Array.from(
      ignore.querySelectorAll("button, [role=\"button\"]"),
    )) {
      control.remove();
    }
    if (
      (ignore.textContent ?? "").trim().length === 0 &&
      ignore.querySelector("img") === null
    ) {
      ignore.remove();
    }
  }
  for (const button of Array.from(
    root.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
  )) {
    const text = toggleButtonText(button);
    if (text !== SHOW_MORE_TEXT && text !== SHOW_LESS_TEXT) continue;
    const parent = button.parentElement;
    if (
      parent !== null &&
      parent.classList.contains("justify-end") &&
      parent.querySelectorAll("button").length === 1
    ) {
      parent.remove();
    } else {
      button.remove();
    }
  }
  removeMessageActionChrome(root);
  convertButtonsToBlocks(root);
  clearCollapsedPresentation(root);
}

function cloneMessageColumn(column: HTMLElement): HTMLElement {
  const clone = column.cloneNode(true) as HTMLElement;
  sanitizeClonedContent(clone);
  return clone;
}

function escapeHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value);
}

function escapeStyleText(value: string): string {
  return value.replace(/<\/style/giu, "<\\/style");
}

function resolveHref(href: string, baseUri: string): string {
  try {
    return new URL(href, baseUri).href;
  } catch {
    return href;
  }
}

function collectDocumentStyles(doc: Document): string {
  const parts: string[] = [];
  for (const style of Array.from(doc.querySelectorAll("style"))) {
    const css = style.textContent ?? "";
    if (css.trim().length > 0) {
      parts.push(`<style>${escapeStyleText(css)}</style>`);
    }
  }
  const seen = new Set<string>();
  for (const link of Array.from(
    doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]'),
  )) {
    if (link.disabled) continue;
    const href = link.getAttribute("href");
    if (!href) continue;
    const absolute = resolveHref(href, doc.baseURI);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    parts.push(
      `<link rel="stylesheet" href="${escapeHtmlAttribute(absolute)}">`,
    );
  }
  try {
    for (const sheet of Array.from(doc.adoptedStyleSheets ?? [])) {
      if (sheet.disabled) continue;
      const css = Array.from(sheet.cssRules)
        .map((rule) => rule.cssText)
        .join("\n");
      if (css.trim().length > 0) {
        parts.push(`<style>${escapeStyleText(css)}</style>`);
      }
    }
  } catch {
    // Cross-origin or otherwise unreadable adopted stylesheets are skipped.
  }
  return parts.join("\n");
}

export interface BuildPrintDocumentOptions {
  title: string;
  bodyHtml: string;
  sourceDocument?: Document;
}

export function buildPrintDocument(options: BuildPrintDocumentOptions): string {
  const doc = options.sourceDocument ?? document;
  const base =
    doc.baseURI && doc.baseURI !== "about:blank"
      ? `<base href="${escapeHtmlAttribute(doc.baseURI)}">`
      : "";
  return [
    "<!doctype html>",
    '<html lang="en" class="light">',
    "<head>",
    '<meta charset="utf-8">',
    base,
    `<title>${escapeHtmlText(options.title)}</title>`,
    collectDocumentStyles(doc),
    `<style data-thread-export-print="">${PRINT_CSS}</style>`,
    "</head>",
    "<body>",
    options.bodyHtml,
    "</body>",
    "</html>",
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

export interface BuildConversationPrintHtmlOptions {
  root?: HTMLElement;
  sourceDocument?: Document;
}

export async function buildConversationPrintHtml(
  options: BuildConversationPrintHtmlOptions = {},
): Promise<string> {
  const doc = options.root?.ownerDocument ?? options.sourceDocument ?? document;
  const root = options.root ?? findActiveThreadWindow(doc);
  if (root === null) {
    throw new Error("No open conversation was found. Open the thread and try again.");
  }
  const columns = Array.from(
    root.querySelectorAll<HTMLElement>("[data-message-column]"),
  );
  if (columns.length === 0) {
    throw new Error("No rendered messages were found in this conversation.");
  }
  const snapshot = captureScrollPositions(root, columns);
  const restoreExpansion = await expandOverflowInColumns(columns);
  let bodyHtml: string;
  try {
    const container = doc.createElement("div");
    container.setAttribute("data-thread-export-root", "");
    for (const column of columns) {
      const article = doc.createElement("article");
      article.setAttribute("data-thread-export-message", "");
      article.setAttribute(
        "data-thread-export-role",
        column.getAttribute("data-message-column") || "user",
      );
      article.appendChild(cloneMessageColumn(column));
      container.appendChild(article);
    }
    bodyHtml = container.outerHTML;
  } finally {
    restoreExpansion();
    await nextFrame(ownerView(doc));
    restoreScrollPositions(snapshot, ownerView(doc));
    await nextFrame(ownerView(doc));
  }
  return buildPrintDocument({
    title: "bb conversation",
    bodyHtml,
    sourceDocument: doc,
  });
}

export interface BuildMessagePrintHtmlOptions {
  messageId: string;
  role?: string;
  sourceDocument?: Document;
}

export async function buildMessagePrintHtml(
  options: BuildMessagePrintHtmlOptions,
): Promise<string> {
  const doc = options.sourceDocument ?? document;
  const row = findMessageRow(doc, options.messageId);
  if (row === null) {
    throw new Error("This message is no longer on screen. Scroll to it and try again.");
  }
  const column = row.querySelector<HTMLElement>("[data-message-column]");
  if (column === null) {
    if (row.querySelector("[data-sent-message-inline-editor-host]") !== null) {
      throw new Error("Finish editing the message before exporting it.");
    }
    throw new Error("This message cannot be exported because its content is not rendered.");
  }
  const snapshot = captureScrollPositions(row, [column]);
  const restoreExpansion = await expandOverflowInColumns([column]);
  let bodyHtml: string;
  try {
    const container = doc.createElement("div");
    container.setAttribute("data-thread-export-root", "");
    const article = doc.createElement("article");
    article.setAttribute("data-thread-export-message", "");
    article.setAttribute(
      "data-thread-export-role",
      options.role ?? (column.getAttribute("data-message-column") || "user"),
    );
    article.appendChild(cloneMessageColumn(column));
    container.appendChild(article);
    bodyHtml = container.outerHTML;
  } finally {
    restoreExpansion();
    await nextFrame(ownerView(doc));
    restoreScrollPositions(snapshot, ownerView(doc));
    await nextFrame(ownerView(doc));
  }
  return buildPrintDocument({
    title: "bb message",
    bodyHtml,
    sourceDocument: doc,
  });
}

function elementForNode(node: Node | null): Element | null {
  if (node === null) return null;
  if (node.nodeType === Node.ELEMENT_NODE) return node as Element;
  return node.parentElement;
}

function normalizeSelectionText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

export function captureSelectionHtml(expectedText?: string): string | null {
  const doc = document;
  const selection = doc.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }
  const selectedText = selection.toString();
  if (
    expectedText !== undefined &&
    normalizeSelectionText(selectedText) !== normalizeSelectionText(expectedText)
  ) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (range.collapsed) return null;
  try {
    const wrapper = doc.createElement("div");
    wrapper.appendChild(range.cloneContents());
    sanitizeClonedContent(wrapper);
    if (wrapper.innerHTML.trim().length === 0) return null;
    const anchor = elementForNode(range.commonAncestorContainer);
    const pre = anchor?.closest("pre");
    if (pre !== null && pre !== undefined && wrapper.querySelector("pre") === null) {
      const code = anchor?.closest("code");
      const preClone = doc.createElement("pre");
      preClone.className = pre.className;
      const codeClone = doc.createElement("code");
      codeClone.className = code?.className || "font-mono text-xs";
      while (wrapper.firstChild) codeClone.appendChild(wrapper.firstChild);
      preClone.appendChild(codeClone);
      wrapper.appendChild(preClone);
    } else {
      const inlineCode = anchor?.closest("code") ?? null;
      if (
        pre === null &&
        inlineCode !== null &&
        wrapper.querySelector("code") === null
      ) {
        const codeClone = doc.createElement("code");
        codeClone.className = inlineCode.className || "font-mono text-xs";
        while (wrapper.firstChild) codeClone.appendChild(wrapper.firstChild);
        wrapper.appendChild(codeClone);
      }
    }
    return wrapper.innerHTML;
  } catch {
    return null;
  }
}

export interface BuildSelectionPrintHtmlOptions {
  text: string;
  html: string | null;
  sourceDocument?: Document;
}

export function buildSelectionPrintHtml(
  options: BuildSelectionPrintHtmlOptions,
): string {
  const doc = options.sourceDocument ?? document;
  const container = doc.createElement("div");
  container.setAttribute("data-thread-export-root", "");
  const article = doc.createElement("article");
  article.setAttribute("data-thread-export-message", "");
  article.setAttribute("data-thread-export-role", "selection");
  const prose = doc.createElement("div");
  prose.setAttribute("data-markdown-preview", "");
  prose.className =
    "max-w-none break-words text-sm leading-relaxed text-foreground";
  if (options.html !== null && options.html.trim().length > 0) {
    prose.innerHTML = options.html;
  } else {
    const paragraph = doc.createElement("p");
    paragraph.className = "whitespace-pre-wrap break-words";
    paragraph.textContent = options.text;
    prose.appendChild(paragraph);
  }
  article.appendChild(prose);
  container.appendChild(article);
  return buildPrintDocument({
    title: "bb selection",
    bodyHtml: container.outerHTML,
    sourceDocument: doc,
  });
}

function waitForIframeLoad(
  iframe: HTMLIFrameElement,
  view: Window,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      iframe.removeEventListener("load", finish);
      view.clearTimeout(timer);
      resolve();
    };
    iframe.addEventListener("load", finish, { once: true });
    const timer = view.setTimeout(finish, timeoutMs);
  });
}

function waitForDocumentAssets(doc: Document, view: Window): Promise<void> {
  const fonts =
    doc.fonts && typeof doc.fonts.ready?.then === "function"
      ? doc.fonts.ready.catch(() => undefined)
      : Promise.resolve();
  const images = Array.from(doc.images).map((image) => {
    if (image.complete) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => resolve();
      image.addEventListener("load", done, { once: true });
      image.addEventListener("error", done, { once: true });
    });
  });
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      view.clearTimeout(timer);
      resolve();
    };
    const timer = view.setTimeout(finish, 5000);
    void Promise.all([fonts, ...images]).then(
      () => nextFrame(view).then(finish),
      finish,
    );
  });
}

export async function printHtmlDocument(
  html: string,
  title: string,
): Promise<void> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    throw new Error("Printing is only available in the bb app window.");
  }
  const view = window;
  const previousFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("data-thread-export-frame", "");
  iframe.setAttribute("aria-hidden", "true");
  iframe.tabIndex = -1;
  iframe.title = title;
  iframe.style.cssText =
    "position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0;pointer-events:none;background:#fff;";
  iframe.srcdoc = html;
  const loaded = waitForIframeLoad(iframe, view, 5000);
  document.body.appendChild(iframe);
  let cleaned = false;
  let cleanupTimer: number | undefined;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (cleanupTimer !== undefined) view.clearTimeout(cleanupTimer);
    iframe.remove();
    if (previousFocus?.isConnected) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        // Focus restoration is best-effort.
      }
    }
  };
  try {
    await loaded;
    const doc = iframe.contentDocument;
    const printWindow = iframe.contentWindow;
    if (doc === null || printWindow === null) {
      throw new Error("Could not prepare the print frame.");
    }
    await waitForDocumentAssets(doc, printWindow);
    printWindow.addEventListener("afterprint", cleanup, { once: true });
    cleanupTimer = view.setTimeout(cleanup, 60000);
    printWindow.focus();
    printWindow.print();
  } catch (error) {
    cleanup();
    throw error;
  }
}

export interface ExportMessageToPdfOptions {
  messageId: string;
  role?: string;
  threadId?: string;
}

export async function exportMessageToPdf(
  options: ExportMessageToPdfOptions,
): Promise<void> {
  const html = await buildMessagePrintHtml({
    messageId: options.messageId,
    ...(options.role === undefined ? {} : { role: options.role }),
  });
  const title = `bb ${options.role ?? "message"} — ${options.messageId}`;
  await printHtmlDocument(html, title);
}

export interface ExportConversationToPdfOptions {
  threadId?: string;
}

export async function exportConversationToPdf(
  _options: ExportConversationToPdfOptions = {},
): Promise<void> {
  const html = await buildConversationPrintHtml();
  await printHtmlDocument(html, "bb conversation");
}

export interface ExportSelectionToPdfOptions {
  text: string;
  snapshotHtml: string | null;
}

export async function exportSelectionToPdf(
  options: ExportSelectionToPdfOptions,
): Promise<void> {
  if (options.text.trim().length === 0) {
    throw new Error("Select some text to export.");
  }
  const freshHtml = captureSelectionHtml(options.text);
  const html = buildSelectionPrintHtml({
    text: options.text,
    html: freshHtml ?? options.snapshotHtml,
  });
  await printHtmlDocument(html, "bb selection");
}
