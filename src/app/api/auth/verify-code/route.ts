import { getCloudflareContext } from "@opennextjs/cloudflare";
import { NextResponse, type NextRequest } from "next/server";

import { getAuthOptions, getCodeStore } from "~/server/auth";
import { getAdapter } from "~/server/d1-adapter";
import { handleVerifyCode } from "~/server/signin-code";

/**
 * POST /api/auth/verify-code { email, code } — the in-context leg of
 * the APP AUTH STANDARD. The 6-digit code from the sign-in email is
 * typed into whichever context the user is in (browser tab or the
 * Add-to-Home-Screen app, whose cookie jar the email link can never
 * reach); on success this creates the same database session a link
 * click produces and sets NextAuth's session cookie HERE, in that
 * context. See src/server/signin-code.ts for the burn/lock rules.
 */
export async function POST(req: NextRequest) {
  let body: { email?: unknown; code?: unknown };
  try {
    body = (await req.json()) as { email?: unknown; code?: unknown };
  } catch {
    return NextResponse.json(
      { error: "Enter the 6-digit code from your email." },
      { status: 400 },
    );
  }
  const email = typeof body.email === "string" ? body.email : "";
  const code = typeof body.code === "string" ? body.code : "";

  // Resolve NEXTAUTH_URL the same way getAuthOptions does (worker env
  // first) — it decides the secure cookie name NextAuth itself uses.
  let authUrl = process.env.NEXTAUTH_URL;
  try {
    const workerUrl = getCloudflareContext().env.NEXTAUTH_URL;
    if (typeof workerUrl === "string" && workerUrl.length > 0) {
      authUrl = workerUrl;
    }
  } catch {
    // Not in a worker request scope — process.env stands.
  }
  const secure = (authUrl ?? "").startsWith("https://");
  const ip =
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;

  // Touch the options builder so per-request env sync runs exactly as
  // for the NextAuth handler (the adapter below is the same instance
  // shape it would build).
  void getAuthOptions();

  const result = await handleVerifyCode({
    store: getCodeStore(),
    adapter: getAdapter(),
    email,
    code,
    ip,
    secure,
  });
  if (result.status !== 200) {
    return NextResponse.json(
      { error: result.error },
      { status: result.status },
    );
  }
  const res = NextResponse.json({ ok: true, email: result.email });
  res.headers.set("set-cookie", result.cookie);
  return res;
}
