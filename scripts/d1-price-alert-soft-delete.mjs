#!/usr/bin/env node
// PriceAlert soft-delete D1 checks (todo softdelete-r3-holdr-2026-12-20). Same
// interface as d1-platform-separation.mjs so holdr-d1-migrate runs either one:
//
//   node scripts/d1-price-alert-soft-delete.mjs pre  --local|--remote  > pre.json
//   node scripts/d1-price-alert-soft-delete.mjs post --local|--remote --pre pre.json
//
// COUNTS ONLY (public repo). post exits 1 when the column is missing, a row was
// dropped, or any existing row came out already soft-deleted.
import { readFileSync } from "node:fs";
import { cmd, notice as annotate, one, opt, hasCol } from "./d1-check.mjs";

const notice = (msg) => annotate("d1-price-alert-soft-delete", msg);

function snapshot() {
  const migrated = hasCol("PriceAlert", "deletedAt");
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
