import { NextRequest } from "next/server";

import { generateInsightsStream, insightsInputSchema } from "~/server/ai";
import { aiErrorText } from "~/server/ai-errors";

/**
 * Streaming portfolio insights via Server-Sent Events.
 * POST JSON body: insightsInputSchema, including the user's provider, model
 * and (BYOK) key. Returns text/event-stream with `data: <token>` lines
 * (each token is a JSON-encoded string), terminated by `data: [DONE]`.
 * Failures arrive as `data: {"error": "<message>"}`.
 */
export async function POST(req: NextRequest) {
  const parsed = insightsInputSchema.safeParse(
    await req.json().catch(() => null),
  );
  if (!parsed.success) {
    return new Response("Invalid request", { status: 400 });
  }
  const body = parsed.data;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        const gen = generateInsightsStream(body);
        for await (const token of gen) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(token)}\n\n`),
          );
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } catch (e) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ error: aiErrorText(e) })}\n\n`),
        );
      }
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
