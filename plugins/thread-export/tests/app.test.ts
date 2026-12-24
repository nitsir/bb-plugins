// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type {
  ExperimentalMessageActionItemInput,
  ExperimentalMessageActionSelectionInput,
  PluginThreadActionItemInput,
} from "@get-bb/plugin-sdk";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";

describe("thread-export app registration", () => {
  it("registers menu actions for messages, selections, and conversations", async () => {
    const app = await loadPluginApp(() => import("../app"));

    expect(app.messageActions).toHaveLength(1);
    const messageAction = app.messageActions[0]!;
    expect(messageAction.id).toBe("exportPdf");
    expect(messageAction.experimental_placement).toBe("menu");
    expect(messageAction.experimental_group).toBe("1_copy");
    expect(messageAction.icon).toBe("Download");

    expect(app.threadActions).toHaveLength(1);
    const threadAction = app.threadActions[0]!;
    expect(threadAction.id).toBe("exportConversationPdf");
    expect(threadAction.group).toBe("1_open");
    expect(threadAction.icon).toBe("Download");

    const context = {
      sdk: {},
      navigate: {},
      panel: {},
      composer: null,
      threadRequests: {
        requestArchive: async () => {},
        requestDelete: async () => {},
      },
    };
    const message = {
      id: "message-1",
      threadId: "thread-1",
      role: "assistant" as const,
      text: "Готовый ответ",
      sourceSeqEnd: 2,
      experimental_messageSeq: 2,
      experimental_settled: true,
      experimental_attachments: [],
      experimental_imageUrls: [],
    };
    const messageInput = {
      ...context,
      message,
      requestEdit: null,
      data: undefined,
    } as unknown as ExperimentalMessageActionItemInput<undefined>;
    const item = messageAction.experimental_item?.(messageInput);
    expect(item?.label).toBe("Export message as PDF");
    expect(typeof item?.run).toBe("function");

    const emptyInput = {
      ...messageInput,
      message: { ...message, text: "" },
    } as unknown as ExperimentalMessageActionItemInput<undefined>;
    expect(messageAction.experimental_item?.(emptyInput)).toBeNull();

    const selectionInput = {
      ...messageInput,
      selection: { text: "Выделенный текст", markdown: "**Выделенный** текст" },
    } as unknown as ExperimentalMessageActionSelectionInput<undefined>;
    const selectionItem = messageAction.experimental_selectionItem?.(selectionInput);
    expect(selectionItem?.label).toBe("Export selection as PDF");

    const thread = {
      id: "thread-1",
      projectId: "project-1",
    } as unknown as PluginThreadActionItemInput<string | null>["thread"];
    const activeThreadInput = {
      ...context,
      thread,
      data: "thread-1",
    } as unknown as PluginThreadActionItemInput<string | null>;
    const threadItem = threadAction.item(activeThreadInput);
    expect(threadItem?.label).toBe("Export conversation as PDF");
    expect(typeof threadItem?.run).toBe("function");

    const inactiveThreadInput = {
      ...activeThreadInput,
      data: "thread-2",
    } as unknown as PluginThreadActionItemInput<string | null>;
    expect(threadAction.item(inactiveThreadInput)).toBeNull();
  });
});
