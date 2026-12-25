import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";

/** Minimal D1 binding over node:sqlite, so the real createD1Db SQL runs. */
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
  return { prepare: (sql: string) => stmt(sql) } as unknown as D1Database;
}
