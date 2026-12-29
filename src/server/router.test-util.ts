import type { AnyRouter } from "@trpc/server";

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
