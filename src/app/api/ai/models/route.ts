import { z } from "zod";

import { listErrorText } from "~/server/ai-errors";
import { listProviderModels } from "~/server/ai-models";
import { PROVIDERS } from "~/server/ai-providers";

const inputSchema = z.object({
  provider: z.enum(PROVIDERS.map((p) => p.id) as [string, ...string[]]),
  /** The user's own key: used for this one question, never stored or logged. */
  apiKey: z.string().trim().max(300).nullable().default(null),
});

/**
 * The models a provider offers now: `{models: [{id, name}]}`, or a 502 with
 * `{error}`, the provider's own words.
 * POST, so that a key is never part of a URL.
 */
export async function POST(req: Request) {
  const parsed = inputSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return Response.json({ error: "Invalid request" }, { status: 400 });
  const { apiKey } = parsed.data;
  const provider = PROVIDERS.find((p) => p.id === parsed.data.provider)!;
  try {
    const models = await listProviderModels(provider.id, apiKey);
    return Response.json({ models: models.map(({ id, name }) => ({ id, name })) });
  } catch (e) {
    const error = listErrorText(e, apiKey);
    console.warn(`[ai] ${provider.id} model list failed:`, error);
    return Response.json({ error }, { status: 502 });
  }
}
