import { listModels } from "@dawn-studio/ai-cache";

import type { ProviderId } from "~/server/ai-providers";

/**
 * The models a provider offers now, asked from that provider. No list is kept
 * in the code: when the provider cannot be read, that is an error to show.
 */

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
}

export interface ListedModel {
  id: string;
  name: string;
  /** Thinks first, and counts that against the token cap. */
  reasoning?: boolean;
  /** Workers AI only: what this account pays. */
  price?: Price;
}

/** Prices by model id, from Cloudflare's catalog. A model without a full token price is left out. */
function readPrices(catalog: string): Map<string, Price> {
  const { models } = JSON.parse(catalog) as {
    models: { name: string; properties?: { property_id?: string; value?: unknown }[] }[];
  };
  const prices = new Map<string, Price>();
  for (const { name, properties } of models) {
    const value = properties?.find((p) => p.property_id === "price")?.value;
    const rows = (Array.isArray(value) ? value : []) as { unit?: string; price?: unknown }[];
    const usd = (unit: string) => {
      const price = rows.find((r) => r.unit === unit)?.price;
      return typeof price === "number" && price >= 0 ? price : undefined;
    };
    const input = usd("per M input tokens");
    const output = usd("per M output tokens");
    if (input !== undefined && output !== undefined) prices.set(name, { input, output });
  }
  return prices;
}

async function readCatalog(): Promise<ListedModel[]> {
  let catalog = "";
  const models = await listModels("workers-ai", {
    // listModels leaves the price out; read it from the same answer.
    fetch: async (url, init) => {
      const res = await fetch(url, init);
      catalog = await res.text();
      return new Response(catalog, { status: res.status });
    },
  });
  const prices = readPrices(catalog);
  const all = [...prices.values()];
  // No price on record: count the dearest one, so a new model cannot run cheap.
  const dearest = all.length
    ? {
        input: Math.max(...all.map((p) => p.input)),
        output: Math.max(...all.map((p) => p.output)),
      }
    : undefined;
  return models.map((m) => ({
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    price: prices.get(m.id) ?? dearest,
  }));
}

/** The catalog is 1 MB and the same for everyone; a user's own list is never kept. */
const CATALOG_MS = 10 * 60_000;
let catalog: { at: number; models: ListedModel[] } | null = null;

/** @throws ModelListError with the provider's own words. A failure is never cached. */
export async function listProviderModels(
  provider: ProviderId,
  apiKey?: string | null,
): Promise<ListedModel[]> {
  if (provider !== "cloudflare")
    return listModels(provider, { apiKey: apiKey ?? undefined });
  if (!catalog || Date.now() - catalog.at > CATALOG_MS)
    catalog = { at: Date.now(), models: await readCatalog() };
  return catalog.models;
}
