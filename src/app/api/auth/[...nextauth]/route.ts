import { type NextRequest } from "next/server";
import NextAuth from "next-auth";

import { getAuthOptions, getCodeStore } from "~/server/auth";
import { RATE_WINDOW_MS, SEND_LIMIT_IP } from "~/server/signin-code";

// Auth options are built per request so the Prisma client picks up the D1
// binding, which only resolves inside a request on Cloudflare Workers.
async function handler(
  req: NextRequest,
  ctx: { params: Promise<Record<string, string | string[]>> },
) {
  // APP AUTH STANDARD, per-IP send limit (10/IP/10min): the per-email
  // limit lives in sendVerificationRequest, but the sender's IP only
  // exists here, on the request. Checked before NextAuth mints
  // anything; a parse failure fails open (the per-email limit and
  // NextAuth's own flow still stand).
  if (
    req.method === "POST" &&
    req.nextUrl.pathname.endsWith("/signin/email")
  ) {
    try {
      const form = await req.clone().formData();
      const email = String(form.get("email") ?? "")
        .trim()
        .toLowerCase();
      if (email) {
        const ip =
          req.headers.get("cf-connecting-ip") ??
          req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
          "unknown";
        const allowed = await getCodeStore().hitRateLimit(
          `send:ip:${ip}`,
          SEND_LIMIT_IP,
          RATE_WINDOW_MS,
          Date.now(),
        );
        if (!allowed) {
          return new Response(
            JSON.stringify({
              error: "Too many sign-in emails — wait a few minutes.",
            }),
            {
              status: 429,
              headers: { "content-type": "application/json" },
            },
          );
        }
      }
    } catch {
      // Body wasn't form data we could read — let NextAuth handle it.
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call
  return (NextAuth(getAuthOptions()) as (r: NextRequest, c: unknown) => Promise<Response>)(req, ctx);
}

export { handler as GET, handler as POST };
