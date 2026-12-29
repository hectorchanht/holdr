/**
 * 20261229190000_push_owner on real SQLite: a saved credential keeps its secret
 * and gains its broker; push subscriptions restart empty, each with an owner.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const MIGRATIONS = path.resolve(__dirname, "../../prisma/migrations");
const TARGET = "20261229190000_push_owner";
const sql = (dir: string) => readFileSync(path.join(MIGRATIONS, dir, "migration.sql"), "utf8");

function migrated() {
  const db = new DatabaseSync(":memory:");
  for (const dir of readdirSync(MIGRATIONS).filter((d) => /^\d{14}_/.test(d) && d < TARGET).sort()) db.exec(sql(dir));
  db.exec(`
    INSERT INTO "User" ("id") VALUES ('u1'), ('u2');
    INSERT INTO "BrokerCredential" ("id","userId","encToken","encQueryId","iv","createdAt","updatedAt")
      VALUES ('c1','u1','tok','qid','iv','2026-01-01','2026-02-01');
    INSERT INTO "PushSubscription" ("id","endpoint","p256dh","auth") VALUES ('s1','https://push/1','p','a');
  `);
  db.exec(sql(TARGET));
  return db;
}
const addCred = (db: DatabaseSync, id: string, userId: string, broker: string) =>
  db.exec(`INSERT INTO "BrokerCredential" ("id","userId","broker","encToken","encQueryId","iv","updatedAt")
    VALUES ('${id}','${userId}','${broker}','t','q','i','2026-01-01')`);

it("keeps every saved credential, now named as IBKR's", () => {
  expect(migrated().prepare(`SELECT * FROM "BrokerCredential"`).all()).toEqual([
    { id: "c1", userId: "u1", broker: "ibkr", encToken: "tok", encQueryId: "qid", iv: "iv", createdAt: "2026-01-01", updatedAt: "2026-02-01" },
  ]);
});

it("allows one credential per user and broker", () => {
  const db = migrated();
  addCred(db, "c2", "u1", "webull");
  addCred(db, "c3", "u2", "ibkr");
  expect(() => addCred(db, "c4", "u1", "ibkr")).toThrow(/UNIQUE/);
  expect(() => addCred(db, "c5", "nobody", "ibkr")).toThrow(/FOREIGN KEY/);
});

it("a push subscription needs a real owner and goes with the account", () => {
  const db = migrated();
  const rows = () => db.prepare(`SELECT "id" FROM "PushSubscription"`).all();
  const add = (cols: string, vals: string) =>
    db.exec(`INSERT INTO "PushSubscription" ("id","endpoint","p256dh","auth"${cols}) VALUES ('s2','https://push/2','p','a'${vals})`);
  expect(rows()).toEqual([]);
  expect(() => add("", "")).toThrow(/NOT NULL/);
  expect(() => add(`,"userId"`, ",'nobody'")).toThrow(/FOREIGN KEY/);
  add(`,"userId"`, ",'u1'");
  db.exec(`DELETE FROM "User" WHERE "id" = 'u1'`);
  expect(rows()).toEqual([]);
});
