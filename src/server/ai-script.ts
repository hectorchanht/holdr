import {
  lockScriptSync,
  warmScript,
  type ZhScript,
} from "@dawn-studio/zh-convert";

import type { AiLocale } from "~/server/ai";

/**
 * The script lock for AI text. A model told to write Traditional Chinese still
 * slips into Simplified now and then, so every answer passes here before it
 * reaches a reader (canon conv-690). English answers are left alone.
 */
async function locker(
  locale: AiLocale,
): Promise<((text: string) => string) | null> {
  if (locale === "en") return null;
  const target: ZhScript = locale;
  await warmScript(target);
  return (text) =>
    text
      .split("\n")
      .map((line) => lockScriptSync(line, target))
      .join("\n");
}

export async function lockAiText(
  text: string,
  locale: AiLocale,
): Promise<string> {
  const lock = await locker(locale);
  return lock ? lock(text) : text;
}

/** No Chinese phrase runs across these, so the text up to one can be converted. */
const LAST_BREAK = /^[\s\S]*[\s。！？；，、：」』）!?;,:)]/;

/**
 * Same lock for a stream. Models split words between chunks and the conversion
 * reads whole phrases (头|发 → 頭髮), so text waits until the next break.
 */
export async function* lockAiStream(
  chunks: AsyncIterable<string>,
  locale: AiLocale,
): AsyncGenerator<string, void, unknown> {
  const lock = await locker(locale);
  if (!lock) {
    yield* chunks;
    return;
  }
  let held = "";
  for await (const chunk of chunks) {
    held += chunk;
    const ready = LAST_BREAK.exec(held)?.[0];
    if (!ready) continue;
    held = held.slice(ready.length);
    yield lock(ready);
  }
  if (held) yield lock(held);
}
