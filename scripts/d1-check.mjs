// Shared by the d1-*.mjs migration checks: arguments, read-only queries through
// wrangler, and the one-line annotation each check prints.
import { execFileSync } from "node:child_process";

const [first, ...rest] = process.argv.slice(2);
export const cmd = first;
export const where = rest.includes("--remote") ? "--remote" : "--local";
export const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };

function read(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "stonk-go-db", where, "--json", "--command", sql], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 << 20,
  });
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed[0] : parsed).results ?? [];
}
/** Checks only read, so a query that fails in transit is safe to repeat once. */
export function q(sql) {
  try { return read(sql); } catch { return read(sql); }
}
export const one = (sql) => Object.values(q(sql)[0] ?? { v: null })[0];
export const hasCol = (table, col) => q(`PRAGMA table_info("${table}")`).some((c) => c.name === col);
export const notice = (name, msg) => console.error(`::notice title=${name} ${cmd} ${where}::${msg}`);
