-- Sign-in code leg + auth rate limits (APP AUTH STANDARD, 2026-11-28).
-- Apply manually in the Cloudflare D1 console; deploys do not run migrations.
-- SignInCode: one live 6-digit code per email, minted in the same send
-- as the NextAuth magic link; only sha256('code:' || code) is stored.
CREATE TABLE IF NOT EXISTS "SignInCode" (
    "identifier" TEXT NOT NULL PRIMARY KEY,
    "codeHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- AuthRateLimit: fixed-window counters keyed "send:email:<addr>",
-- "send:ip:<ip>", "code:email:<addr>", "code:ip:<ip>".
CREATE TABLE IF NOT EXISTS "AuthRateLimit" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "count" INTEGER NOT NULL,
    "windowStart" DATETIME NOT NULL
);
