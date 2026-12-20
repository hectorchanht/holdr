/**
 * Seam test for R3 "soft delete by default" (canon Dawn-App-Playbook §A, conv-575;
 * todo softdelete-r3-holdr-2026-12-20). Real SQLite with every committed
 * migration replayed, the real createD1Db SQL, and the real alerts router.
 * Fails if removing an alert drops the row, if a removed alert still shows up
 * in a read or still fires, or if a hard DELETE on PriceAlert comes back.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { D1Database } from "@cloudflare/workers-types";

vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));

import { createD1Db, type AppDb } from "./d1db";
import { alertsRouter } from "./api/routers/alerts";
import { createCallerFactory } from "./api/trpc";

const ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS = path.join(ROOT, "prisma/migrations");
const TARGET = "20261220120000_price_alert_soft_delete";

function migrate(db: DatabaseSync, upTo: (name: string) => boolean) {
  for (const dir of readdirSync(MIGRATIONS).filter((d) => /^\d{14}_/.test(d)).sort()) {
    if (upTo(dir)) db.exec(readFileSync(path.join(MIGRATIONS, dir, "migration.sql"), "utf8"));
  }
}

/** Minimal D1 binding over node:sqlite, so the real createD1Db SQL runs. */
function d1Shim(db: DatabaseSync): D1Database {
  const stmt = (sql: string, binds: unknown[] = []) => {
    const args = binds.map((b) => (b === undefined ? null : b)) as never[];
    return {
      bind: (...b: unknown[]) => stmt(sql, b),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    };
  };
  return { prepare: (sql: string) => stmt(sql) } as unknown as D1Database;
}

function setup() {
  const sqlite = new DatabaseSync(":memory:");
  migrate(sqlite, () => true);
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','a@example.com'),('u2','b@example.com')`);
  const db: AppDb = createD1Db(d1Shim(sqlite));
  const caller = (userId: string) =>
    createCallerFactory(alertsRouter)({
      db,
      session: { user: { id: userId, email: `${userId}@example.com` }, expires: "2099-01-01" },
      headers: new Headers(),
    } as never);
  return { sqlite, db, caller };
}

describe("PriceAlert soft-delete migration", () => {
  it("adds a nullable deletedAt and keeps every existing row live", () => {
    const sqlite = new DatabaseSync(":memory:");
    migrate(sqlite, (d) => d < TARGET);
    sqlite.exec(`INSERT INTO "PriceAlert" ("id","userId","email","symbol","targetPrice","direction")
                 VALUES ('a','u1','e','AAPL',1,'above'),('b','u1','e','MSFT',2,'below')`);
    migrate(sqlite, (d) => d === TARGET);
    const col = (sqlite.prepare(`PRAGMA table_info("PriceAlert")`).all() as Array<{ name: string; notnull: number }>)
      .find((c) => c.name === "deletedAt");
    expect(col?.notnull).toBe(0);
    expect(sqlite.prepare(`SELECT COUNT(*) n FROM "PriceAlert" WHERE "deletedAt" IS NULL`).get()).toEqual({ n: 2 });
  });
});

describe("alerts router soft-deletes through the D1 adapter (seam)", () => {
  it("remove stamps deletedAt, keeps the row, and hides it from list", async () => {
    const { sqlite, caller } = setup();
    const keep = await caller("u1").create({ symbol: "aapl", targetPrice: 200, direction: "above" });
    const gone = await caller("u1").create({ symbol: "msft", targetPrice: 300, direction: "below" });
    await caller("u1").remove({ id: gone.id });

    const row = sqlite.prepare(`SELECT "active","deletedAt" FROM "PriceAlert" WHERE "id" = ?`).get(gone.id) as {
      active: number;
      deletedAt: string | null;
    };
    expect(row.deletedAt).not.toBeNull();
    expect(row.active).toBe(0);
    expect((await caller("u1").list()).map((a) => a.id)).toEqual([keep.id]);
    // Removing it twice is NOT_FOUND, not a second stamp.
    await expect(caller("u1").remove({ id: gone.id })).rejects.toThrow(/not found/i);
  });

  it("another user cannot remove someone else's alert", async () => {
    const { caller } = setup();
    const a = await caller("u1").create({ symbol: "nvda", targetPrice: 1, direction: "above" });
    await expect(caller("u2").remove({ id: a.id })).rejects.toThrow(/not found/i);
    expect(await caller("u1").list()).toHaveLength(1);
  });

  it("a removed alert never fires: active + deletedAt:null reads skip it", async () => {
    const { db, caller } = setup();
    const a = await caller("u1").create({ symbol: "tsla", targetPrice: 1, direction: "above" });
    await caller("u1").remove({ id: a.id });
    // Even if something re-arms it, the check routes' filter keeps it out.
    await db.priceAlert.update({ where: { id: a.id }, data: { active: true } });
    expect(await db.priceAlert.findMany({ where: { active: true, deletedAt: null } })).toEqual([]);
  });

  it("re-creating after a remove makes a new live alert (the removed one is not reused)", async () => {
    const { caller } = setup();
    const a = await caller("u1").create({ symbol: "amd", targetPrice: 10, direction: "above" });
    await caller("u1").remove({ id: a.id });
    const b = await caller("u1").create({ symbol: "amd", targetPrice: 20, direction: "above" });
    expect(b.id).not.toBe(a.id);
    expect((await caller("u1").list()).map((x) => [x.id, x.targetPrice])).toEqual([[b.id, 20]]);
  });
});

describe("no hard delete on PriceAlert (R3 guard)", () => {
  it("the D1 adapter exposes no priceAlert.delete", () => {
    const { db } = setup();
    expect("delete" in db.priceAlert).toBe(false);
  });

  it("no source file issues DELETE FROM PriceAlert or priceAlert.delete(", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f)) {
          const text = readFileSync(p, "utf8");
          if (/DELETE\s+FROM\s+"?PriceAlert"?|priceAlert\.delete(Many)?\s*\(/.test(text)) offenders.push(path.relative(ROOT, p));
        }
      }
    };
    walk(path.join(ROOT, "src"));
    expect(offenders).toEqual([]);
  });
});
