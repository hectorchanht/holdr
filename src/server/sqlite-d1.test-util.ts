/** Test-only: every committed migration on in-memory SQLite, behind a minimal D1 binding. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";

const MIGRATIONS = path.resolve(__dirname, "../../prisma/migrations");

/** `users` get a User row each: every trade-log row must belong to one. */
export function freshSqlite(...users: string[]): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const dir of readdirSync(MIGRATIONS).filter((d) => /^\d{14}_/.test(d)).sort()) {
    db.exec(readFileSync(path.join(MIGRATIONS, dir, "migration.sql"), "utf8"));
  }
  for (const id of users) db.prepare(`INSERT INTO "User" ("id","email") VALUES (?,?)`).run(id, `${id}@example.com`);
  return db;
}

export function d1Shim(db: DatabaseSync): D1Database {
  const stmt = (sql: string, binds: unknown[] = []) => {
    const args = binds.map((b) => (b === undefined ? null : b)) as never[];
    return {
      bind: (...b: unknown[]) => stmt(sql, b),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    };
  };
  return {
    prepare: (sql: string) => stmt(sql),
    // In order, but not atomic like real D1: do not test rollback with it.
    batch: (stmts: ReturnType<typeof stmt>[]) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database;
}
