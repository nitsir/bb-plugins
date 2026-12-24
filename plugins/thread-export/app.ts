import {
  experimental_MESSAGE_ACTION_GROUPS as MESSAGE_GROUPS,
  experimental_THREAD_ACTION_GROUPS as THREAD_GROUPS,
} from "@get-bb/plugin-sdk";
import {
  definePluginApp,
  experimental_showErrorToast,
  useBbContext,
} from "@get-bb/plugin-sdk/app";
import {
  captureSelectionHtml,
  exportConversationToPdf,
  exportMessageToPdf,
  exportSelectionToPdf,
} from "./lib/print-export";

function reportExportError(error: unknown, fallbackMessage: string): void {
  experimental_showErrorToast({ error, fallbackMessage });
}

function useActiveThreadId(): string | null {
  const { threadId } = useBbContext();
  return threadId;
}

function safeCaptureSelectionHtml(expectedText: string): string | null {
  try {
    return captureSelectionHtml(expectedText);
  } catch {
    return null;
  }
}

export default definePluginApp((app) => {
  app.slots.messageAction({
    id: "exportPdf",
    title: "Export as PDF",
    icon: "Download",
    experimental_placement: "menu",
    experimental_group: MESSAGE_GROUPS.copy,
    experimental_order: 30,
    experimental_item: ({ message }) => {
      const hasContent =
        message.text.trim().length > 0 ||
        message.experimental_attachments.length > 0 ||
        message.experimental_imageUrls.length > 0;
      if (!hasContent) return null;
      return {
        label: "Export message as PDF",
        icon: "Download",
        async run() {
          try {
            await exportMessageToPdf({
              messageId: message.id,
              role: message.role,
              threadId: message.threadId,
            });
          } catch (error) {
            reportExportError(error, "Failed to export message as PDF");
          }
        },
      };
    },
    experimental_selectionItem: ({ selection }) => {
      const text = selection.text.trim();
      if (text.length === 0) return null;
      const snapshotHtml = safeCaptureSelectionHtml(selection.text);
      return {
        label: "Export selection as PDF",
        icon: "Download",
        async run() {
          try {
            await exportSelectionToPdf({ text: selection.text, snapshotHtml });
          } catch (error) {
            reportExportError(error, "Failed to export selection as PDF");
          }
        },
      };
    },
  });

  app.slots.experimental_threadAction({
    id: "exportConversationPdf",
    group: THREAD_GROUPS.open,
    order: 40,
    title: "Export conversation as PDF",
    icon: "Download",
    useData: useActiveThreadId,
    item: ({ thread, data: activeThreadId }) =>
      activeThreadId !== thread.id
        ? null
        : {
            label: "Export conversation as PDF",
            icon: "Download",
            async run() {
              try {
                await exportConversationToPdf({ threadId: thread.id });
              } catch (error) {
                reportExportError(error, "Failed to export conversation as PDF");
              }
            },
          },
  });
});
