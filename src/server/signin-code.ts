/**
 * The 6-digit sign-in code leg — Holdr's half of the APP AUTH STANDARD
 * (Hector 2026-10-20, fleet-wide): every sign-in email carries BOTH a
 * magic link (a button to click) AND a 6-digit code, as ONE login
 * intent — using either burns both, single-use, 15-minute expiry, the
 * code dies after 5 wrong attempts, sends are rate-limited to
 * 3/email/10min (+10/IP/10min).
 *
 * Why the code exists: a magic link opens in the default browser, but
 * an Add-to-Home-Screen app lives in an isolated cookie jar, so the
 * browser's session never reaches it. The code is typed into whichever
 * context the user is actually in, and the session is created THERE.
 *
 * NextAuth v4's EmailProvider owns the link leg (its verification
 * token). This module owns the code leg, keyed to the same email
 * (identifier): minting happens inside sendVerificationRequest, and
 * mutual burn is enforced both ways —
 *   · code verified  → the outstanding NextAuth verification tokens
 *     for the email are deleted (the link dies), and
 *   · link clicked   → NextAuth consumes its token through the
 *     adapter, and the wrapped adapter (see d1-adapter.ts) deletes
 *     the code row.
 *
 * Hash format follows @dawn-studio/auth: sha256hex('code:' + code);
 * the raw code only ever exists in the email. Code generation is
 * rejection-sampled off a full uint32 — no modulo bias (same
 * construction as the lib's randomCode).
 *
 * Storage sits behind a tiny store interface: D1 raw SQL in
 * production (Workers), Prisma locally. The verify flow is pure
 * logic over (store, adapter) so tests can drive the REAL D1 adapter
 * against an in-memory D1 and prove the session it creates.
 */

import type { D1Database } from "@cloudflare/workers-types";
import type { Adapter } from "next-auth/adapters";

export const CODE_TTL_MS = 15 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 5;
export const SEND_LIMIT_EMAIL = 3;
export const SEND_LIMIT_IP = 10;
export const VERIFY_LIMIT_EMAIL = 10;
export const VERIFY_LIMIT_IP = 50;
export const RATE_WINDOW_MS = 10 * 60 * 1000;
/** NextAuth v4's default database-session lifetime (30 days). */
export const SESSION_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

// --- crypto helpers (mirroring @dawn-studio/auth core) -----------------

export async function sha256hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(s),
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Crypto-random 6-digit code (100000–999999), rejection-sampled. */
export function randomCode(): string {
  const min = 100000;
  const range = 900000;
  const limit = 4294967296 - (4294967296 % range);
  const b = new Uint32Array(1);
  do {
    crypto.getRandomValues(b);
  } while (b[0]! >= limit);
  return String(min + (b[0]! % range));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// --- store --------------------------------------------------------------

export interface SignInCodeRow {
  codeHash: string;
  attempts: number;
  /** Epoch ms. */
  expires: number;
}

export interface SignInCodeStore {
  getCode(email: string): Promise<SignInCodeRow | null>;
  putCode(email: string, row: SignInCodeRow): Promise<void>;
  setCodeAttempts(email: string, attempts: number): Promise<void>;
  deleteCode(email: string): Promise<void>;
  /** Burn the link leg: drop every outstanding NextAuth token. */
  deleteVerificationTokens(email: string): Promise<void>;
  /**
   * Fixed-window counter. Returns true when this hit is within the
   * limit (and counts it); false when the limit is already reached.
   */
  hitRateLimit(
    key: string,
    limit: number,
    windowMs: number,
    now: number,
  ): Promise<boolean>;
}

type RawRow = Record<string, unknown>;

export function d1CodeStore(db: D1Database): SignInCodeStore {
  const q = (sql: string, ...params: unknown[]) =>
    db.prepare(sql).bind(...params);
  return {
    async getCode(email) {
      const r = await q(
        `SELECT "codeHash", "attempts", "expires" FROM "SignInCode" WHERE "identifier" = ?`,
        email,
      ).first<RawRow>();
      if (!r) return null;
      return {
        codeHash: r.codeHash as string,
        attempts: r.attempts as number,
        expires: new Date(r.expires as string).getTime(),
      };
    },
    async putCode(email, row) {
      await q(
        `INSERT INTO "SignInCode" ("identifier", "codeHash", "attempts", "expires")
         VALUES (?, ?, ?, ?)
         ON CONFLICT("identifier") DO UPDATE SET
           "codeHash" = excluded."codeHash",
           "attempts" = excluded."attempts",
           "expires" = excluded."expires"`,
        email,
        row.codeHash,
        row.attempts,
        new Date(row.expires).toISOString(),
      ).run();
    },
    async setCodeAttempts(email, attempts) {
      await q(
        `UPDATE "SignInCode" SET "attempts" = ? WHERE "identifier" = ?`,
        attempts,
        email,
      ).run();
    },
    async deleteCode(email) {
      await q(
        `DELETE FROM "SignInCode" WHERE "identifier" = ?`,
        email,
      ).run();
    },
    async deleteVerificationTokens(email) {
      await q(
        `DELETE FROM "VerificationToken" WHERE "identifier" = ?`,
        email,
      ).run();
    },
    async hitRateLimit(key, limit, windowMs, now) {
      const r = await q(
        `SELECT "count", "windowStart" FROM "AuthRateLimit" WHERE "key" = ?`,
        key,
      ).first<RawRow>();
      const windowStart = r
        ? new Date(r.windowStart as string).getTime()
        : null;
      if (!r || windowStart === null || now - windowStart >= windowMs) {
        await q(
          `INSERT INTO "AuthRateLimit" ("key", "count", "windowStart")
           VALUES (?, ?, ?)
           ON CONFLICT("key") DO UPDATE SET
             "count" = excluded."count",
             "windowStart" = excluded."windowStart"`,
          key,
          1,
          new Date(now).toISOString(),
        ).run();
        return true;
      }
      const count = r.count as number;
      if (count >= limit) return false;
      await q(
        `UPDATE "AuthRateLimit" SET "count" = ? WHERE "key" = ?`,
        count + 1,
        key,
      ).run();
      return true;
    },
  };
}

/**
 * Prisma-backed store for local dev (no D1 binding). Typed loosely —
 * the models are in prisma/schema.prisma (SignInCode / AuthRateLimit).
 */
interface PrismaLike {
  signInCode: {
    findUnique(a: unknown): Promise<RawRow | null>;
    upsert(a: unknown): Promise<unknown>;
    update(a: unknown): Promise<unknown>;
    deleteMany(a: unknown): Promise<unknown>;
  };
  authRateLimit: {
    findUnique(a: unknown): Promise<RawRow | null>;
    upsert(a: unknown): Promise<unknown>;
    update(a: unknown): Promise<unknown>;
  };
  verificationToken: {
    deleteMany(a: unknown): Promise<unknown>;
  };
}

export function prismaCodeStore(client: unknown): SignInCodeStore {
  const prisma = client as PrismaLike;
  return {
    async getCode(email) {
      const r = await prisma.signInCode.findUnique({
        where: { identifier: email },
      });
      if (!r) return null;
      return {
        codeHash: r.codeHash as string,
        attempts: r.attempts as number,
        expires: new Date(r.expires as string).getTime(),
      };
    },
    async putCode(email, row) {
      const data = {
        codeHash: row.codeHash,
        attempts: row.attempts,
        expires: new Date(row.expires),
      };
      await prisma.signInCode.upsert({
        where: { identifier: email },
        create: { identifier: email, ...data },
        update: data,
      });
    },
    async setCodeAttempts(email, attempts) {
      await prisma.signInCode.update({
        where: { identifier: email },
        data: { attempts },
      });
    },
    async deleteCode(email) {
      await prisma.signInCode.deleteMany({ where: { identifier: email } });
    },
    async deleteVerificationTokens(email) {
      await prisma.verificationToken.deleteMany({
        where: { identifier: email },
      });
    },
    async hitRateLimit(key, limit, windowMs, now) {
      const r = await prisma.authRateLimit.findUnique({ where: { key } });
      const windowStart = r
        ? new Date(r.windowStart as string).getTime()
        : null;
      if (!r || windowStart === null || now - windowStart >= windowMs) {
        const data = { count: 1, windowStart: new Date(now) };
        await prisma.authRateLimit.upsert({
          where: { key },
          create: { key, ...data },
          update: data,
        });
        return true;
      }
      const count = r.count as number;
      if (count >= limit) return false;
      await prisma.authRateLimit.update({
        where: { key },
        data: { count: count + 1 },
      });
      return true;
    },
  };
}

// --- mint / burn --------------------------------------------------------

/** Mint a fresh code for the email (replacing any live one). */
export async function mintSignInCode(
  store: SignInCodeStore,
  email: string,
  now: number = Date.now(),
): Promise<string> {
  const code = randomCode();
  await store.putCode(email, {
    codeHash: await sha256hex(`code:${code}`),
    attempts: 0,
    expires: now + CODE_TTL_MS,
  });
  return code;
}

/** Burn the code leg (the link was used, or the intent is over). */
export async function burnSignInCode(
  store: SignInCodeStore,
  email: string,
): Promise<void> {
  await store.deleteCode(email);
}

// --- verify -------------------------------------------------------------

export type VerifyCodeOutcome =
  | {
      ok: true;
      sessionToken: string;
      sessionExpires: Date;
      userId: string;
      email: string;
    }
  | { ok: false };

const FAIL: VerifyCodeOutcome = { ok: false };

/**
 * Redeem a code: on success the code row AND the outstanding magic
 * link are burned, the user is found-or-created (email marked
 * verified — typing the code proves control of the inbox), and a
 * database session is created through the app's own NextAuth adapter,
 * exactly the session a link click would produce.
 *
 * Every failure is the same { ok: false } — the answer never says
 * whether the email, the code, the expiry or the lock was the reason.
 */
export async function verifySignInCode(
  store: SignInCodeStore,
  adapter: Adapter,
  rawEmail: string,
  rawCode: string,
  now: number = Date.now(),
): Promise<VerifyCodeOutcome> {
  const email = rawEmail.trim().toLowerCase();
  const code = rawCode.trim();
  if (!/^\d{6}$/.test(code)) return FAIL;

  const row = await store.getCode(email);
  if (!row) return FAIL;
  if (row.expires <= now) {
    await store.deleteCode(email);
    return FAIL;
  }
  if (row.attempts >= MAX_CODE_ATTEMPTS) {
    await store.deleteCode(email);
    return FAIL;
  }

  const guessHash = await sha256hex(`code:${code}`);
  if (!timingSafeEqual(guessHash, row.codeHash)) {
    const attempts = row.attempts + 1;
    // The 5th wrong guess burns the code outright (and with it the
    // intent — a fresh email must be requested).
    if (attempts >= MAX_CODE_ATTEMPTS) await store.deleteCode(email);
    else await store.setCodeAttempts(email, attempts);
    return FAIL;
  }

  // Success: mutual burn, then the session.
  await store.deleteCode(email);
  await store.deleteVerificationTokens(email);

  let user = await adapter.getUserByEmail!(email);
  if (!user) {
    user = await adapter.createUser!({
      email,
      emailVerified: new Date(now),
      name: null,
      image: null,
    } as never);
  } else if (!user.emailVerified) {
    user = await adapter.updateUser!({
      id: user.id,
      emailVerified: new Date(now),
    } as never);
  }

  const sessionToken = crypto.randomUUID();
  const sessionExpires = new Date(now + SESSION_MAX_AGE_MS);
  await adapter.createSession!({
    sessionToken,
    userId: user.id,
    expires: sessionExpires,
  });
  return { ok: true, sessionToken, sessionExpires, userId: user.id, email };
}

// --- session cookie -------------------------------------------------------

/**
 * NextAuth v4's database-session cookie name: `__Secure-` prefixed
 * when the auth URL is https (its useSecureCookies default). The
 * value is the raw sessionToken — exactly what NextAuth's own
 * callback sets, so /api/auth/session resolves it through the
 * adapter's getSessionAndUser like any link-click session.
 */
export function sessionCookieName(secure: boolean): string {
  return secure
    ? "__Secure-next-auth.session-token"
    : "next-auth.session-token";
}

export function sessionCookieHeader(
  token: string,
  expires: Date,
  secure: boolean,
): string {
  const parts = [
    `${sessionCookieName(secure)}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${expires.toUTCString()}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * The verify-code route's whole decision, kept pure over
 * (store, adapter) so tests drive the real thing: rate limits first
 * (lib defaults: 10/email + 50/IP per 10 min on verify), then the
 * redemption. Returns the HTTP shape the route serialises.
 */
export async function handleVerifyCode(args: {
  store: SignInCodeStore;
  adapter: Adapter;
  email: string;
  code: string;
  ip: string | null;
  secure: boolean;
  now?: number;
}): Promise<
  | { status: 200; cookie: string; email: string }
  | { status: 400 | 401 | 429; error: string }
> {
  const now = args.now ?? Date.now();
  const email = args.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !/^\d{6}$/.test(args.code.trim())) {
    return { status: 400, error: "Enter the 6-digit code from your email." };
  }
  const emailOk = await args.store.hitRateLimit(
    `code:email:${email}`,
    VERIFY_LIMIT_EMAIL,
    RATE_WINDOW_MS,
    now,
  );
  const ipOk = args.ip
    ? await args.store.hitRateLimit(
        `code:ip:${args.ip}`,
        VERIFY_LIMIT_IP,
        RATE_WINDOW_MS,
        now,
      )
    : true;
  if (!emailOk || !ipOk) {
    return {
      status: 429,
      error: "Too many attempts — wait a few minutes and try again.",
    };
  }
  const out = await verifySignInCode(
    args.store,
    args.adapter,
    email,
    args.code,
    now,
  );
  if (!out.ok) {
    return {
      status: 401,
      error: "That code didn't work — check it and try again.",
    };
  }
  return {
    status: 200,
    cookie: sessionCookieHeader(out.sessionToken, out.sessionExpires, args.secure),
    email: out.email,
  };
}
