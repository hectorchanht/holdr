/**
 * Every localStorage key in shipped code is declared in platform-stores.json
 * with a verdict, in the same change (canon Dawn-App-Playbook §A, "Platform
 * data stays separated"). Without this, only agent-board's 15-minute gate
 * notices, after the push.
 */
import { globSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

type Store = { kind: string; name: string; ok?: string; single?: string; source?: object };

/** Old keys the app still reads or restores but never writes. */
const NOT_WRITTEN = ["holdr.theme", "holdr.dashboard-layout.v1"];

/** `holdr.ui.collapsed.${id}` and the prefix "holdr.tablesort." both name a family, ending in `*`. */
function keysInCode(): string[] {
  const keys = new Set<string>();
  for (const file of globSync("src/**/*.{ts,tsx}")) {
    if (/\.test\.tsx?$/.test(file)) continue;
    for (const [, , key] of readFileSync(file, "utf8").matchAll(/(["'`])(holdr\.(?!lol\b)[^"'`\n]+)\1/g))
      keys.add(key!.replace(/\$\{[^}]*\}/g, "*").replace(/\.$/, ".*"));
  }
  return [...keys].filter((k) => !NOT_WRITTEN.includes(k)).sort();
}

it("every storage key is declared with a verdict, and none is stale", () => {
  const { stores } = JSON.parse(readFileSync("platform-stores.json", "utf8")) as { stores: Store[] };
  const declared = stores
    .filter((s) => s.kind === "localStorage" && (s.ok ?? s.single ?? s.source))
    .map((s) => s.name);
  expect(declared.sort()).toEqual(keysInCode());
});
