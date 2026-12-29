import { buildSignInEmail } from "@dawn-studio/auth";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import {
  getServerSession,
  type DefaultSession,
  type NextAuthOptions,
} from "next-auth";
import DiscordProvider from "next-auth/providers/discord";
import EmailProvider from "next-auth/providers/email";
import GoogleProvider from "next-auth/providers/google";

import { env } from "~/env";
import { getAdapter } from "~/server/d1-adapter";
import { getAuthDb } from "~/server/db";
import {
  CODE_TTL_MS,
  MAX_CODE_ATTEMPTS,
  RATE_WINDOW_MS,
  SEND_LIMIT_EMAIL,
  d1CodeStore,
  mintSignInCode,
  prismaCodeStore,
  type SignInCodeStore,
} from "~/server/signin-code";

/**
 * Module augmentation for `next-auth` types. Allows us to add custom properties to the `session`
 * object and keep type safety.
 *
 * @see https://next-auth.js.org/getting-started/typescript#module-augmentation
 */
declare module "next-auth" {
  interface Session extends DefaultSession {
    user: {
      id: string;
      // ...other properties
      // role: UserRole;
    } & DefaultSession["user"];
  }

  // interface User {
  //   // ...other properties
  //   // role: UserRole;
  // }
}

function getResendKey(): string | null {
  let key: unknown;
  try {
    // On Cloudflare Workers, dashboard secrets live on the worker env.
    key = getCloudflareContext().env.RESEND_API_KEY;
  } catch {
    // Not in a worker request scope — local dev falls through to process.env.
  }
  key ??= process.env.RESEND_API_KEY;
  return typeof key === "string" && key.length > 0 ? key : null;
}

function getEmailFrom(): string {
  let from: unknown;
  try {
    from = getCloudflareContext().env.EMAIL_FROM;
  } catch {
    // ignore — fall through to process.env
  }
  from ??= process.env.EMAIL_FROM;
  return typeof from === "string" && from.length > 0
    ? from
    : "Holdr <login@holdr.lol>";
}

/** The code-leg store for this request: D1 on Workers, Prisma locally. */
export function getCodeStore(): SignInCodeStore {
  try {
    const db = getCloudflareContext().env.DB as
      | import("@cloudflare/workers-types").D1Database
      | undefined;
    if (db) return d1CodeStore(db);
  } catch {
    // Not in a worker request scope — local dev falls through to Prisma.
  }
  return prismaCodeStore(getAuthDb());
}

/**
 * Passwordless sign-in email via the Resend HTTP API (Workers have no SMTP).
 * Throws a clear error when RESEND_API_KEY is missing so the UI can show it.
 *
 * APP AUTH STANDARD: the email carries the magic link as a BUTTON and
 * a 6-digit code as one login intent (the united @dawn-studio/auth
 * template). The code is minted here, on the same send as the link;
 * either redemption burns both (see src/server/signin-code.ts).
 * Sends are rate-limited to 3/email/10min (the per-IP limit rides on
 * the auth route handler, which is where the request IP exists).
 */
async function sendVerificationRequest(params: {
  identifier: string;
  url: string;
  provider: { from?: string };
}) {
  const apiKey = getResendKey();
  if (!apiKey) {
    throw new Error(
      "Email login is not configured: set the RESEND_API_KEY secret.",
    );
  }
  const store = getCodeStore();
  const allowed = await store.hitRateLimit(
    `send:email:${params.identifier}`,
    SEND_LIMIT_EMAIL,
    RATE_WINDOW_MS,
    Date.now(),
  );
  if (!allowed) {
    throw new Error(
      "Too many sign-in emails — wait a few minutes and try again.",
    );
  }
  const code = await mintSignInCode(store, params.identifier);
  const mail = buildSignInEmail({
    appName: "Holdr",
    domain: "holdr.lol",
    brandColor: "#059669",
    link: params.url,
    code,
    toEmail: params.identifier,
    ttlMs: CODE_TTL_MS,
    maxAttempts: MAX_CODE_ATTEMPTS,
  });
  const from = params.provider.from ?? getEmailFrom();
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [params.identifier],
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // Never include the API key in the error.
    throw new Error(
      `Could not send the sign-in email (Resend responded ${res.status}). ${body.slice(0, 200)}`,
    );
  }
}

/**
 * Options for NextAuth.js used to configure adapters, providers, callbacks, etc.
 *
 * Built per request (not at module scope) so the D1 binding and worker env
 * resolve inside a request on Cloudflare Workers.
 *
 * The trade log belongs to the signed-in user (protectedProcedure, scoped by
 * user id). A visitor can look around and connect a broker for this browser
 * only; signing in also saves broker credentials (encrypted server-side).
 */
export const getAuthOptions = (): NextAuthOptions => {
  // NextAuth builds magic-link URLs from process.env.NEXTAUTH_URL, but on
  // Cloudflare Workers the dashboard variable lives on the worker env, not
  // process.env — and if it's missing NextAuth falls back to localhost.
  // Sync it per request so sign-in emails always point at the public domain.
  try {
    const workerUrl = getCloudflareContext().env.NEXTAUTH_URL;
    if (typeof workerUrl === "string" && workerUrl.length > 0) {
      process.env.NEXTAUTH_URL = workerUrl;
    }
  } catch {
    // Not in a worker request scope — local dev uses process.env as-is.
  }

  const providers: NextAuthOptions["providers"] = [
    EmailProvider({
      from: getEmailFrom(),
      // APP AUTH STANDARD: the link (and the code minted beside it)
      // live for 15 minutes — not NextAuth's 24-hour default.
      maxAge: CODE_TTL_MS / 1000,
      sendVerificationRequest,
    }),
  ];
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    providers.push(
      GoogleProvider({
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      }),
    );
  }
  if (env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET) {
    providers.push(
      DiscordProvider({
        clientId: env.DISCORD_CLIENT_ID,
        clientSecret: env.DISCORD_CLIENT_SECRET,
      }),
    );
    /**
     * ...add more providers here.
     *
     * Most other providers require a bit more work than the Discord provider. For example, the
     * GitHub provider requires you to add the `refresh_token_expires_in` field to the Account
     * model. Refer to the NextAuth.js docs for the provider you want to use. Example:
     *
     * @see https://next-auth.js.org/providers/github
     */
  }

  return {
    // Database sessions: the session callback always receives the DB user,
    // and sign-out actually invalidates server-side.
    session: { strategy: "database" },
    secret: env.NEXTAUTH_SECRET,
    callbacks: {
      session: ({ session, user }) => ({
        ...session,
        user: {
          ...session.user,
          id: user.id,
        },
      }),
    },
    adapter: getAdapter(),
    providers,
    pages: {
      signIn: "/login",
    },
  };
};

/**
 * Wrapper for `getServerSession` so that you don't need to import the `authOptions` in every file.
 */
export const getServerAuthSession = () => getServerSession(getAuthOptions());

/** True when the server can actually send magic-link emails. */
export function isEmailConfigured(): boolean {
  return getResendKey() != null;
}
