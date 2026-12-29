#!/usr/bin/env node
// Ledger soft-delete D1 checks (todo janitor-repair-mac32-softdelete-r3). Same
// interface as the other d1-*.mjs scripts so holdr-d1-migrate runs any of them:
//
//   node scripts/d1-ledger-soft-delete.mjs pre  --local|--remote  > pre.json
//   node scripts/d1-ledger-soft-delete.mjs post --local|--remote --pre pre.json
//
// COUNTS ONLY (public repo). post exits 1 when a column or the live-key index is
// missing, a row was lost, or the migration itself soft-deleted a row.
import { readFileSync } from "node:fs";
import { cmd, hasCol, notice as annotate, one, opt } from "./d1-check.mjs";

const NAME = "d1-ledger-soft-delete";
const TABLES = ["Transaction", "PortfolioSnapshot"];
const count = (sql) => Number(one(`SELECT COUNT(*) n FROM ${sql}`));

function snapshot() {
  const s = { migrated: TABLES.every((t) => hasCol(t, "deletedAt")) };
  for (const t of TABLES) {
    s[t] = count(`"${t}"`);
    if (s.migrated) s[`${t}Deleted`] = count(`"${t}" WHERE "deletedAt" IS NOT NULL`);
  }
  s.liveKey = count(`"sqlite_master" WHERE "name" = 'Transaction_userId_externalId_live_key'`);
  return s;
}

if (cmd !== "pre" && cmd !== "post") {
  console.error(`usage: ${NAME}.mjs pre|post --local|--remote [--pre f]`);
  process.exit(2);
}
const s = snapshot();
const fail = [];
if (cmd === "post") {
  const pre = JSON.parse(readFileSync(opt("--pre"), "utf8"));
  if (!s.migrated) fail.push("deletedAt missing");
  if (s.liveKey !== 1) fail.push("live-key index missing");
  for (const t of TABLES) {
    if (s[t] !== pre[t]) fail.push(`${t} rows ${pre[t]} -> ${s[t]}`);
    if (s[`${t}Deleted`]) fail.push(`${s[`${t}Deleted`]} ${t} rows soft-deleted by the migration`);
  }
}
annotate(NAME, JSON.stringify({ ...s, fail }));
console.log(JSON.stringify(s));
if (fail.length) {
  console.error(`::error title=${NAME}::${fail.join("; ")}`);
  process.exit(1);
}
