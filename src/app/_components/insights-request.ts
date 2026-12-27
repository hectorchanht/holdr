import { type RouterInputs } from "~/trpc/react";
import { type AiPick } from "~/app/_components/ai-settings";

type InsightsInput = RouterInputs["portfolio"]["insights"];
/** The portfolio as the insights prompt sees it. */
export type InsightsSnapshot = Omit<InsightsInput, "provider" | "model" | "apiKey">;

export function insightsRequest(snapshot: InsightsSnapshot, pick: AiPick): InsightsInput {
  return {
    ...snapshot,
    provider: pick.provider,
    model: pick.model,
    apiKey: pick.apiKey || null,
  };
}

function hashStr(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * Where the answer is cached in this browser. The provider and model are part
 * of it; the API key never is.
 *
 * Workers AI is free, so its answer follows every price move. An answer the
 * user pays for stays until the holdings change or they ask for a new one.
 */
export function insightsCacheKey(snapshot: InsightsSnapshot, pick: AiPick): string {
  const about = pick.needsKey
    ? [snapshot.locale, ...snapshot.positions.map((p) => p.symbol).sort()]
    : snapshot;
  return `holdr.ai.${pick.provider}.${hashStr(JSON.stringify([pick.model, about]))}`;
}
