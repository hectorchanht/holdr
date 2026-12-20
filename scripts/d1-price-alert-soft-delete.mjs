#!/usr/bin/env node
// PriceAlert soft-delete D1 checks (todo softdelete-r3-holdr-2026-12-20). Same
// interface as d1-platform-separation.mjs so holdr-d1-migrate runs either one:
//
//   node scripts/d1-price-alert-soft-delete.mjs pre  --local|--remote  > pre.json
//   node scripts/d1-price-alert-soft-delete.mjs post --local|--remote --pre pre.json
//
// COUNTS ONLY (public repo). post exits 1 when the column is missing, a row was
// dropped, or any existing row came out already soft-deleted.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DB = "stonk-go-db";
const [cmd, ...rest] = process.argv.slice(2);
const where = rest.includes("--remote") ? "--remote" : "--local";
const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };

function q(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, where, "--json", "--command", sql], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 << 20,
  });
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed[0] : parsed).results ?? [];
}
const one = (sql) => Object.values(q(sql)[0] ?? { v: null })[0];
const notice = (msg) => console.error(`::notice title=d1-price-alert-soft-delete ${cmd} ${where}::${msg}`);

function snapshot() {
  const migrated = q(`PRAGMA table_info("PriceAlert")`).some((c) => c.name === "deletedAt");
  const s = { migrated, rows: Number(one(`SELECT COUNT(*) n FROM "PriceAlert"`)), active: Number(one(`SELECT COUNT(*) n FROM "PriceAlert" WHERE "active" = 1`)) };
  if (migrated) s.softDeleted = Number(one(`SELECT COUNT(*) n FROM "PriceAlert" WHERE "deletedAt" IS NOT NULL`));
  return s;
}

if (cmd === "pre") {
  const s = snapshot();
  notice(JSON.stringify(s));
  console.log(JSON.stringify(s));
} else if (cmd === "post") {
  const pre = JSON.parse(readFileSync(opt("--pre"), "utf8"));
  const s = snapshot();
  const fail = [];
  if (!s.migrated) fail.push("PriceAlert.deletedAt missing");
  if (s.rows !== pre.rows) fail.push(`PriceAlert rows ${pre.rows} -> ${s.rows}`);
  if (s.active !== pre.active) fail.push(`PriceAlert active ${pre.active} -> ${s.active}`);
  if (s.softDeleted) fail.push(`${s.softDeleted} rows soft-deleted by the migration`);
  s.fail = fail;
  notice(JSON.stringify(s));
  console.log(JSON.stringify(s));
  if (fail.length) { console.error(`::error title=d1-price-alert-soft-delete::${fail.join("; ")}`); process.exit(1); }
} else {
  console.error("usage: d1-price-alert-soft-delete.mjs pre|post --local|--remote [--pre f]");
  process.exit(2);
}
