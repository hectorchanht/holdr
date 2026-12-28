/**
 * What the READMEs, .env.example and config comments say, checked against the
 * code. A plain `it` holds today and must stay true. Each `it.fails` is a claim
 * that is false today: it turns red once the text (or the code) is corrected,
 * then change it to a plain `it`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const at = (file: string) => path.resolve(__dirname, file);
const read = (file: string) => readFileSync(at(file), "utf8");
const unique = (list: string[]) => [...new Set(list)].sort();
const matches = (text: string, re: RegExp) => unique([...text.matchAll(re)].map((m) => m[1]!));

const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string>; dependencies: Record<string, string> };
const sources = readdirSync(at("src"), { recursive: true, encoding: "utf8" })
  .filter((f) => /\.(ts|tsx|js)$/.test(f) && !f.includes('test'))
  .map((f) => read(path.join("src", f)));
const envSchema = matches(read("src/env.js"), /^ {4}([A-Z][A-Z0-9_]+): z\./gm);

describe.each(["README.md", "README.en.md"])("%s", (file) => {
  const readme = read(file);

  it("names only npm scripts that exist", () => {
    const named = matches(readme, /npm run ([\w:]+)/g);
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((s) => !(s in pkg.scripts))).toEqual([]);
  });

  it("names only source and migration files that exist", () => {
    const named = matches(readme, /((?:src|prisma)\/[\w./-]+\.(?:ts|tsx|sql|prisma))/g);
    expect(named.length).toBeGreaterThan(1);
    expect(named.filter((f) => !existsSync(at(f)))).toEqual([]);
  });

  it("lists only environment variables the schema knows", () => {
    const table = matches(readme, /^\| (.+?) \|/gm).join(" ");
    const named = matches(table, /`([A-Z][A-Z0-9_]+)`/g);
    expect(named.length).toBeGreaterThan(3);
    expect(named.filter((v) => !envSchema.includes(v))).toEqual([]);
  });

  // Production talks to D1 through src/server/d1db.ts; nothing imports the adapter.
  it.fails("credits @prisma/adapter-d1 only if the code imports it", () => {
    const imported = sources.some((s) => s.includes("@prisma/adapter-d1"));
    expect(readme.includes("@prisma/adapter-d1")).toBe(imported);
  });

  // The Prisma datasource is sqlite, so a Postgres/MySQL URL fails validation.
  it.fails("offers Postgres/MySQL only if the Prisma provider is not sqlite", () => {
    const sqlite = read("prisma/schema.prisma").includes('provider = "sqlite"');
    expect(sqlite && readme.includes('Postgres/MySQL')).toBe(false);
  });

  // A signed-in user can save the token to the account (ibkr.saveCredentials).
  it.fails("does not say the IBKR token is never stored on the server", () => {
    expect(readme.replace(/\s+/g, " ")).not.toMatch(/never stored on the server|絕不儲存在 server/);
  });

  it.fails("tells the reader to replace only placeholders that are still there", () => {
    const placeholder = "REPLACE_WITH_D1_DATABASE_ID";
    expect(readme.includes(placeholder)).toBe(read("wrangler.jsonc").includes(placeholder));
  });
});

it.fails(".env.example lists every variable of src/env.js", () => {
  const example = read(".env.example");
  expect(envSchema.filter((v) => v !== "NODE_ENV" && !example.includes(v))).toEqual([]);
});

it.fails("migration comments name a workflow that exists", () => {
  const dir = "prisma/migrations";
  const named = readdirSync(at(dir))
    .filter((d) => /^\d{14}_/.test(d))
    .flatMap((d) => matches(read(`${dir}/${d}/migration.sql`), /via the ([\w-]+) workflow/g));
  const existing = readdirSync(at(".github/workflows")).map((f) => f.replace(/\.ya?ml$/, ""));
  expect(unique(named).filter((w) => !existing.includes(w))).toEqual([]);
});

// Without this, `npm test` in the main checkout also runs every worktree's copy.
it.fails("vitest leaves .claude/worktrees out", () => {
  expect(read("vitest.config.ts")).toContain(".claude");
});
