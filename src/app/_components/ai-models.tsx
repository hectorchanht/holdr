"use client";

import { useEffect, useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";

import { Button } from "@astryxdesign/core";

import { api, type RouterOutputs } from "~/trpc/react";
import {
  offeredModels,
  useAiSettings,
  type AiModel,
} from "~/app/_components/ai-settings";
import { AstryxScope } from "~/app/_components/astryx-scope";
import { Spinner } from "~/app/_components/ui";

type Meta = RouterOutputs["ai"]["meta"]["providers"][number];

/** One provider and what it says it offers now. */
export interface AiProvider extends Meta {
  /** Undefined while the list loads, when it failed, and without a key. */
  models?: AiModel[];
  loading: boolean;
  /** The provider's own words. */
  listError?: string;
  retry: () => void;
}

/** `message` is the provider's own words. */
async function fetchModels(provider: string, apiKey: string | null): Promise<AiModel[]> {
  const res = await fetch("/api/ai/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, apiKey }),
  });
  const answer = (await res.json().catch(() => ({}))) as {
    models?: AiModel[];
    error?: string;
  };
  if (!answer.models) throw new Error(answer.error ?? `HTTP ${res.status}`);
  return answer.models;
}

/** The value once it has stopped changing: a key being typed is not asked about letter by letter. */
function useSettled<T>(value: T, ms = 600): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** Every provider with its live model list. The chat and the insights card share one fetch. */
export function useAiProviders(): AiProvider[] {
  const { data: meta } = api.ai.meta.useQuery();
  const { apiKeys } = useAiSettings();
  const keys = useSettled(apiKeys);
  const providers = useMemo(() => meta?.providers ?? [], [meta]);
  const lists = useQueries({
    queries: providers.map((p) => {
      const key = p.needsKey ? (keys[p.id] ?? "") : null;
      return {
        queryKey: ["ai-models", p.id, key],
        queryFn: () => fetchModels(p.id, key),
        enabled: key !== "",
        staleTime: 10 * 60_000,
        retry: false,
      };
    }),
  });
  return providers.map((p, i) => {
    const list = lists[i]!;
    // The list of the last key says nothing about the one being typed.
    const typing = p.needsKey && (keys[p.id] ?? "") !== (apiKeys[p.id] ?? "");
    return {
      ...p,
      models: typing ? undefined : list.data,
      loading: list.isFetching || (typing && !!apiKeys[p.id]),
      listError: typing || list.isFetching ? undefined : list.error?.message,
      retry: () => void list.refetch(),
    };
  });
}

/** Selector options: the live list, or the model in use while there is none. */
export const modelOptions = (p: AiProvider, inUse?: string) =>
  offeredModels(p, inUse).map((m) => ({ value: m.id, label: m.name }));

/** Under a model picker: a spinner while a list loads, the provider's own words when it failed. */
export function ModelListState({ providers }: { providers: AiProvider[] }) {
  const failed = providers.filter((p) => p.listError);
  return (
    <>
      {providers.some((p) => p.loading) && (
        <div role="status" aria-label="Getting the model list" className="flex h-5 items-center">
          <Spinner size={14} />
        </div>
      )}
      {failed.map((p) => (
        <div key={p.id} role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="min-w-0 flex-1 basis-48 text-xs text-rose-600 [overflow-wrap:anywhere] dark:text-rose-400">
            Couldn&apos;t get the model list from {p.name}: {p.listError}
          </p>
          <AstryxScope>
            <Button
              variant="secondary"
              size="sm"
              label="Try again"
              aria-label={`Get the ${p.name} model list again`}
              onClick={p.retry}
            />
          </AstryxScope>
        </div>
      ))}
    </>
  );
}
