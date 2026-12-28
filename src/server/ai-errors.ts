import { providerErrorText, redactKey } from "@dawn-studio/ai-cache";

/**
 * Why there is no AI answer, in words that are safe to show and to log:
 * the provider's own text and status, never a key.
 */
export class AiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiError";
  }
}

/** Vendors quote a refused key half-masked ("sk-ab***yz"), which redactKey does not match. */
function withoutKey(text: string, apiKey?: string | null): string {
  return redactKey(text, apiKey ?? undefined)
    .replace(/\bsk-[\w*.…-]+/g, "[key]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

/** From a failed HTTP answer: "OpenAI: Incorrect API key provided: [key] (HTTP 401)". */
export function refusedBy(name: string, body: string, status: number, apiKey: string): AiError {
  return new AiError(`${name}: ${withoutKey(providerErrorText(body, status, apiKey), apiKey)}`);
}

/** From anything thrown on the way to a provider: no network, a timeout, the Workers AI binding's own error. */
export function toAiError(name: string, e: unknown, apiKey?: string | null): AiError {
  if (e instanceof AiError) return e;
  const why = withoutKey(e instanceof Error ? e.message : String(e), apiKey);
  return new AiError(`${name}: ${why || "no reason given"}`);
}

/** The same for the model list, where the page names the provider. */
export const listErrorText = (e: unknown, apiKey?: string | null): string =>
  withoutKey(e instanceof Error ? e.message : String(e), apiKey);

/** What an API answer says. A fault of our own (not an AiError) stays in the server log. */
export function aiErrorText(e: unknown): string {
  if (e instanceof AiError) return e.message;
  console.error("[ai] unexpected failure:", e);
  return "AI_ERROR";
}
