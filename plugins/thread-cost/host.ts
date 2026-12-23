// Runs on every host daemon except the bb server's own machine (which the
// server entry scans in-process). One scanner per worker keeps its parse
// state warm between calls; it only reads this machine's Pi transcripts.
import * as NodePath from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./lib/contract";
import { PiCostScanner } from "./lib/pi-cost";

let scanner: PiCostScanner | null = null;

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    piCosts({ sessionIds }, context) {
      // This worker's persistent dir sits beside the Pi bridge's own data
      // dir (<daemon data dir>/plugins/thread-cost), so the sibling
      // provider-pi bridge sessions are exactly where this daemon keeps
      // them — whatever the daemon's data dir is called. The scanner also
      // searches the usual home-based locations as a fallback.
      const bridgeSessions = NodePath.join(
        context.experimental_paths.dataDir,
        "..",
        "provider-pi",
        "bridge-data",
        "sessions",
      );
      scanner ??= new PiCostScanner({ extraDirs: [bridgeSessions] });
      return scanner.costsForSessions(sessionIds).then((sessions) => ({ sessions }));
    },
  },
  dispose() {
    scanner = null;
  },
});
