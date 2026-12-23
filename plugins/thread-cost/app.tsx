// Thread Cost frontend: two small native surfaces over the same keyed RPC.
//
// * A bare composer banner directly above the message input: last turn,
//   session total, and call count for the thread being composed in.
// * A sidebar row badge (Organize → Rows → Metadata) with the session total.
//
// Both read through `experimental_useRpcKeyedQuery` keyed by bb thread id, so
// the server invalidates exactly the threads whose turns progressed. Nothing
// here touches the transcript or the model context.
import { useMemo } from "react";
import {
  definePluginApp,
  experimental_useRpcKeyedQuery,
  useComposer,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { rpcContract, type ThreadCost } from "./lib/contract";
import { formatBannerText, formatRowTitle, formatUsd } from "./lib/format";

function CostBanner() {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const { data } = experimental_useRpcKeyedQuery({
    contract: rpcContract,
    method: "costs",
    keys: threadId ? [threadId] : [],
    enabled: threadId !== null,
  });
  const cost = threadId ? (data?.[threadId] ?? null) : null;
  if (!cost) return null;
  return (
    <div
      className="flex items-center px-3 py-1 text-xs text-muted-foreground tabular-nums"
      title="Pi cost recorded in this thread's session transcripts"
    >
      <span className="truncate">{formatBannerText(cost)}</span>
    </div>
  );
}

type CostRows = Record<string, ThreadCost | null>;

function useRowCosts({ threads }: ExperimentalThreadRowMetadataDataInput): CostRows {
  const joined = useMemo(
    () =>
      [...new Set(threads.filter((thread) => thread.providerId === "pi").map((thread) => thread.id))]
        .sort()
        .join("\n"),
    [threads],
  );
  const keys = useMemo(() => (joined ? joined.split("\n") : []), [joined]);
  const { data } = experimental_useRpcKeyedQuery({
    contract: rpcContract,
    method: "costs",
    keys,
    enabled: keys.length > 0,
  });
  return data ?? {};
}

function CostBadge({ thread, data }: ExperimentalThreadRowMetadataProps<CostRows>) {
  const cost = data?.[thread.id];
  if (!cost) return null;
  return (
    <span
      title={formatRowTitle(cost)}
      className="text-muted-foreground tabular-nums"
    >
      {formatUsd(cost.sessionUsd, cost.sessionEstimated)}
    </span>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "thread-cost",
    scopes: ["thread"],
    banners: [{ id: "cost", chrome: "bare", component: CostBanner }],
  });
  app.slots.experimental_threadRowMetadata({
    id: "cost",
    order: 10,
    useData: useRowCosts,
    component: CostBadge,
  });
});
