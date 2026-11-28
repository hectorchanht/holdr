/**
 * The sign-in code leg, proven against the REAL D1 adapter
 * (createD1Adapter) over an in-memory D1 shim: the session a code
 * redemption creates is read back through adapter.getSessionAndUser —
 * the exact lookup NextAuth's /api/auth/session performs — so a
 * passing test means the cookie the verify-code route sets signs the
 * user in, not merely that some row exists.
 */
import type { D1Database } from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it } from "vitest";

beforeAll(() => {
  process.env.DATABASE_URL ??= "file:./test.sqlite";
  process.env.SKIP_ENV_VALIDATION ??= "1";
});

// --- in-memory D1 shim ---------------------------------------------------
// Implements just the statement shapes the adapter + code store issue:
// INSERT [ON CONFLICT DO UPDATE], SELECT * / column list with
// "a" = ? [AND "b" = ?], UPDATE … SET … WHERE …, DELETE … WHERE …,
// plus the adapter's Session⨝User join select.

type Row = Record<string, unknown>;

class FakeD1 {
  tables = new Map<string, Row[]>();

  private rows(table: string): Row[] {
    let r = this.tables.get(table);
    if (!r) {
      r = [];
      this.tables.set(table, r);
    }
    return r;
  }

  prepare(sql: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const db = this;
    return {
      bind(...values: unknown[]) {
        return {
          async run() {
            db.exec(sql, values);
            return { success: true };
          },
          async first<T>(): Promise<T | null> {
            return db.query(sql, values) as T | null;
          },
          async all<T>() {
            const r = db.query(sql, values);
            return { results: r ? [r] : [] } as unknown as T;
          },
        };
      },
    };
  }

  private exec(sql: string, v: unknown[]): void {
    const insert = /INSERT INTO "(\w+)" \(([^)]+)\)\s+VALUES/s.exec(sql);
    if (insert) {
      const table = insert[1]!;
      const cols = insert[2]!.split(",").map((c) => c.trim().replace(/"/g, ""));
      const row: Row = {};
      cols.forEach((c, i) => (row[c] = v[i]));
      const conflict = /ON CONFLICT\("(\w+)"\) DO UPDATE SET/.exec(sql);
      if (conflict) {
        const pk = conflict[1]!;
        const existing = this.rows(table).find((r) => r[pk] === row[pk]);
        if (existing) {
          const sets = sql
            .slice(sql.indexOf("DO UPDATE SET"))
            .match(/"(\w+)" = excluded\."(\w+)"/g);
          for (const s of sets ?? []) {
            const col = /"(\w+)"/.exec(s)![1]!;
            existing[col] = row[col];
          }
          return;
        }
      }
      this.rows(table).push(row);
      return;
    }
    const update = /UPDATE "(\w+)" SET (.+?) WHERE (.+)$/s.exec(sql);
    if (update) {
      const table = update[1]!;
      const setCols = [...update[2]!.matchAll(/"(\w+)" = \?/g)].map(
        (m) => m[1]!,
      );
      const whereCols = [...update[3]!.matchAll(/"(\w+)" = \?/g)].map(
        (m) => m[1]!,
      );
      const setVals = v.slice(0, setCols.length);
      const whereVals = v.slice(setCols.length);
      for (const row of this.rows(table)) {
        if (whereCols.every((c, i) => row[c] === whereVals[i])) {
          setCols.forEach((c, i) => (row[c] = setVals[i]));
        }
      }
      return;
    }
    const del = /DELETE FROM "(\w+)" WHERE (.+)$/s.exec(sql);
    if (del) {
      const table = del[1]!;
      const whereCols = [...del[2]!.matchAll(/"(\w+)" = \?/g)].map(
        (m) => m[1]!,
      );
      this.tables.set(
        table,
        this.rows(table).filter(
          (row) => !whereCols.every((c, i) => row[c] === v[i]),
        ),
      );
      return;
    }
    throw new Error(`FakeD1: unsupported statement: ${sql}`);
  }

  private query(sql: string, v: unknown[]): Row | null {
    if (sql.includes('FROM "Session" s JOIN "User" u')) {
      const session = this.rows("Session").find(
        (r) => r.sessionToken === v[0],
      );
      if (!session) return null;
      const user = this.rows("User").find((r) => r.id === session.userId);
      if (!user) return null;
      return {
        sessionToken: session.sessionToken,
        userId: session.userId,
        expires: session.expires,
        uid: user.id,
        uname: user.name,
        uemail: user.email,
        uemailVerified: user.emailVerified,
        uimage: user.image,
      };
    }
    const select = /FROM "(\w+)"(?: \w+)? WHERE (.+)$/s.exec(sql);
    if (select) {
      const table = select[1]!;
      const whereCols = [...select[2]!.matchAll(/"(\w+)" = \?/g)].map(
        (m) => m[1]!,
      );
      const row = this.rows(table).find((r) =>
        whereCols.every((c, i) => r[c] === v[i]),
      );
      return row ?? null;
    }
    throw new Error(`FakeD1: unsupported query: ${sql}`);
  }
}

// --- setup -----------------------------------------------------------------

async function setup() {
  const { createD1Adapter } = await import("~/server/d1-adapter");
  const sc = await import("~/server/signin-code");
  const db = new FakeD1();
  const d1 = db as unknown as D1Database;
  return {
    db,
    adapter: createD1Adapter(d1),
    store: sc.d1CodeStore(d1),
    sc,
  };
}

const EMAIL = "hunter@example.com";
const wrongOf = (code: string) => (code === "000000" ? "111111" : "000000");

// --- tests -------------------------------------------------------------------

describe("signin-code leg (APP AUTH STANDARD)", () => {
  it("code redemption creates a session the adapter resolves to the user — and burns the link", async () => {
    const { adapter, store, sc } = await setup();
    const code = await sc.mintSignInCode(store, EMAIL);
    // The link leg outstanding, as NextAuth would have stored it.
    await adapter.createVerificationToken!({
      identifier: EMAIL,
      token: "hashed-link-token",
      expires: new Date(Date.now() + 15 * 60 * 1000),
    });

    const res = await sc.handleVerifyCode({
      store,
      adapter,
      email: EMAIL,
      code,
      ip: "1.2.3.4",
      secure: true,
    });
    expect(res.status).toBe(200);
    if (res.status !== 200) throw new Error("expected 200");
    // The cookie is NextAuth v4's prod database-session cookie.
    expect(res.cookie.startsWith("__Secure-next-auth.session-token=")).toBe(
      true,
    );
    const token = decodeURIComponent(
      res.cookie.split(";")[0]!.split("=").slice(1).join("="),
    );
    // The exact lookup /api/auth/session performs:
    const found = await adapter.getSessionAndUser!(token);
    expect(found?.user.email).toBe(EMAIL);
    expect(found?.user.emailVerified).toBeInstanceOf(Date);
    expect(found?.session.sessionToken).toBe(token);

    // Mutual burn: the code is gone and the link token no longer redeems.
    expect(await store.getCode(EMAIL)).toBeNull();
    expect(
      await adapter.useVerificationToken!({
        identifier: EMAIL,
        token: "hashed-link-token",
      }),
    ).toBeNull();
  });

  it("using the link burns the code", async () => {
    const { adapter, store, sc } = await setup();
    const code = await sc.mintSignInCode(store, EMAIL);
    await adapter.createVerificationToken!({
      identifier: EMAIL,
      token: "hashed-link-token",
      expires: new Date(Date.now() + 15 * 60 * 1000),
    });
    const vt = await adapter.useVerificationToken!({
      identifier: EMAIL,
      token: "hashed-link-token",
    });
    expect(vt?.identifier).toBe(EMAIL);
    expect(await store.getCode(EMAIL)).toBeNull();
    const after = await sc.verifySignInCode(store, adapter, EMAIL, code);
    expect(after.ok).toBe(false);
  });

  it("wrong code increments attempts and the right code still works", async () => {
    const { adapter, store, sc } = await setup();
    const code = await sc.mintSignInCode(store, EMAIL);
    const bad = await sc.verifySignInCode(
      store,
      adapter,
      EMAIL,
      wrongOf(code),
    );
    expect(bad.ok).toBe(false);
    expect((await store.getCode(EMAIL))?.attempts).toBe(1);
    const good = await sc.verifySignInCode(store, adapter, EMAIL, code);
    expect(good.ok).toBe(true);
  });

  it("5 wrong attempts burn the code — even the right code then fails", async () => {
    const { adapter, store, sc } = await setup();
    const code = await sc.mintSignInCode(store, EMAIL);
    for (let i = 0; i < 5; i++) {
      const r = await sc.verifySignInCode(
        store,
        adapter,
        EMAIL,
        wrongOf(code),
      );
      expect(r.ok).toBe(false);
    }
    expect(await store.getCode(EMAIL)).toBeNull();
    const after = await sc.verifySignInCode(store, adapter, EMAIL, code);
    expect(after.ok).toBe(false);
  });

  it("an expired code fails (15-minute TTL)", async () => {
    const { adapter, store, sc } = await setup();
    const t0 = Date.now();
    const code = await sc.mintSignInCode(store, EMAIL, t0);
    const r = await sc.verifySignInCode(
      store,
      adapter,
      EMAIL,
      code,
      t0 + 16 * 60 * 1000,
    );
    expect(r.ok).toBe(false);
  });

  it("send rate limit: 3 per email per 10 minutes, other keys unaffected", async () => {
    const { store, sc } = await setup();
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      expect(
        await store.hitRateLimit(
          `send:email:${EMAIL}`,
          sc.SEND_LIMIT_EMAIL,
          sc.RATE_WINDOW_MS,
          now,
        ),
      ).toBe(true);
    }
    expect(
      await store.hitRateLimit(
        `send:email:${EMAIL}`,
        sc.SEND_LIMIT_EMAIL,
        sc.RATE_WINDOW_MS,
        now,
      ),
    ).toBe(false);
    expect(
      await store.hitRateLimit(
        "send:email:other@example.com",
        sc.SEND_LIMIT_EMAIL,
        sc.RATE_WINDOW_MS,
        now,
      ),
    ).toBe(true);
    // The window rolls: 10 minutes later the same email may send again.
    expect(
      await store.hitRateLimit(
        `send:email:${EMAIL}`,
        sc.SEND_LIMIT_EMAIL,
        sc.RATE_WINDOW_MS,
        now + sc.RATE_WINDOW_MS + 1,
      ),
    ).toBe(true);
  });

  it("malformed code is a 400 before any lookup", async () => {
    const { adapter, store, sc } = await setup();
    const res = await sc.handleVerifyCode({
      store,
      adapter,
      email: EMAIL,
      code: "12",
      ip: null,
      secure: true,
    });
    expect(res.status).toBe(400);
  });

  it("unknown email gets the same generic 401 as a wrong code", async () => {
    const { adapter, store, sc } = await setup();
    const res = await sc.handleVerifyCode({
      store,
      adapter,
      email: "nobody@example.com",
      code: "123456",
      ip: null,
      secure: false,
    });
    expect(res.status).toBe(401);
    if (res.status === 401) {
      expect(res.error).toContain("didn't work");
    }
  });
});
