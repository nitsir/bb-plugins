import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function threadExport(bb: BbPluginApi) {
  bb.log.info("Thread Export loaded");
}
