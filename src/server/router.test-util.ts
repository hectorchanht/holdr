/**
 * What every router test shares. Import it BEFORE the router under test: its
 * mocks (no session lookup, no Prisma) apply to modules loaded after it.
 */
import type { AnyRouter } from "@trpc/server";
import { vi } from "vitest";

// tRPC reads this at import: outside production it adds 100-500 ms per call.
vi.hoisted(() => vi.stubEnv("NODE_ENV", "production"));
vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));

import { createCallerFactory } from "./api/trpc";
import type { AppDb } from "./d1db";

/** Calls a router as this signed-in user, or as a visitor without one. */
export const callAs = <R extends AnyRouter>(router: R, db: AppDb, userId?: string) =>
  createCallerFactory(router)({
    db,
    session: userId
      ? { user: { id: userId, email: `${userId}@example.com` }, expires: "2099-01-01" }
      : null,
    headers: new Headers(),
  } as never) as ReturnType<R["createCaller"]>;

type Quote = { name?: string | null; price: number | null; prevClose?: number | null };

/** `~/server/market` without the network: real currency rules, given prices and rates. */
export async function marketStub(price: (symbol: string) => Quote, rates: () => Record<string, number> = () => ({ hkd: 8 })) {
  const quote = (symbol: string) => ({ symbol, name: null, prevClose: null, dayChangePct: null, ...price(symbol) });
  return {
    ...(await import("./currency")),
    getQuote: async (s: string) => quote(s),
    getQuotes: async (s: string[]) => s.map(quote),
    getFxRates: async () => rates(),
    resolveSymbolNames: async () => ({}),
  };
}
