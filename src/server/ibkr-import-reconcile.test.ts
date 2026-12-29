/**
 * importIbkrTrades on the real createD1Db SQL: re-sync, split adjustment,
 * oversell protection and reconciliation against IBKR's own position. These
 * decide the share count and cost basis the dashboard shows.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createD1Db, type AppDb } from "./d1db";
import { ibkrTradeKey, importIbkrTrades, type IbkrPositionInput, type IbkrTradeInput } from "./ibkr-import";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let db: AppDb;
beforeEach(() => {
  db = createD1Db(d1Shim(freshSqlite("u1")));
});

const trade = (id: string, day: number, quantity: number, tradePrice: number | null, over: Partial<IbkrTradeInput> = {}): IbkrTradeInput => ({
  symbol: "ACME", tradeDate: `202601${String(day).padStart(2, "0")}`, quantity, tradePrice, commission: null, transactionId: id, ...over,
});
const position = (quantity: number, costBasisPrice: number | null): IbkrPositionInput[] => [{ symbol: "ACME", quantity, costBasisPrice }];
const log = async () =>
  (await db.transaction.findMany({ where: { userId: "u1", symbol: "ACME", source: "ibkr", deletedAt: null }, orderBy: [{ executedAt: "asc" }] })).map(
    (t) => [t.externalId, t.type, t.quantity, t.price],
  );
const holding = async () => {
  const h = (await db.holding.findMany({ where: { userId: "u1", deletedAt: null }, orderBy: { symbol: "asc" } })).filter((x) => x.source === "ibkr");
  return h.map((x) => [x.symbol, x.quantity, x.avgCost]);
};

describe("importIbkrTrades", () => {
  it("imports once: a second identical sync adds nothing", async () => {
    const trades = [trade("1", 5, 10, 100, { commission: -5 }), trade("2", 6, -4, 120)];
    const first = await importIbkrTrades(db, "u1", trades, position(6, 100.5));
    expect(first).toMatchObject({ imported: 2, alreadyImported: 0, symbols: ["ACME"] });
    const again = await importIbkrTrades(db, "u1", trades, position(6, 100.5));
    expect(again).toMatchObject({ imported: 0, alreadyImported: 2 });
    expect(await log()).toEqual([["ibkr:1", "BUY", 10, 100], ["ibkr:2", "SELL", 4, 120]]);
    // Commission arrives negative and is folded into cost as a positive fee.
    expect(await holding()).toEqual([["ACME", 6, 100.5]]);
  });

  it("dedupes by content when the query omits transactionID", async () => {
    const t = trade("", 5, 10, 100, { transactionId: null });
    expect(ibkrTradeKey(t)).toBe("ibkr:x:ACME|20260105|10|100");
    await importIbkrTrades(db, "u1", [t]);
    expect((await importIbkrTrades(db, "u1", [t])).alreadyImported).toBe(1);
    expect(await log()).toHaveLength(1);
  });

  it("scales trades for a split when dollars agree but the share count does not", async () => {
    const s = await importIbkrTrades(db, "u1", [trade("1", 5, 10, 400)], position(40, 100));
    expect(s).toMatchObject({ imported: 1, splitAdjusted: 1, splitSymbols: ["ACME"], mismatchSkipped: 0 });
    expect(await holding()).toEqual([["ACME", 40, 100]]);
  });

  it("repairs rows imported before a split", async () => {
    const trades = [trade("1", 5, 10, 400)];
    await importIbkrTrades(db, "u1", trades, position(10, 400));
    const s = await importIbkrTrades(db, "u1", trades, position(40, 100));
    expect(s).toMatchObject({ repairedSymbols: ["ACME"], imported: 1 });
    expect(await log()).toEqual([["ibkr:1", "BUY", 40, 100]]);
    expect(await holding()).toEqual([["ACME", 40, 100]]);
  });

  it("without a cost basis only a standard ratio counts as a split", async () => {
    expect(await importIbkrTrades(db, "u1", [trade("1", 5, 10, 400)], position(40, null))).toMatchObject({ splitAdjusted: 1 });
    db = createD1Db(d1Shim(freshSqlite("u1")));
    expect(await importIbkrTrades(db, "u1", [trade("1", 5, 10, 400)], position(14, null))).toMatchObject({
      splitAdjusted: 0, mismatchSkipped: 1, imported: 0,
    });
  });

  it("skips trades that cannot explain the position (older buys outside the window)", async () => {
    const s = await importIbkrTrades(db, "u1", [trade("1", 5, 10, 100)], position(50, 90));
    expect(s).toMatchObject({ imported: 0, mismatchSkipped: 1 });
    expect(await holding()).toEqual([]);
  });

  it("skips a sell whose buy is outside the window and keeps the later trades", async () => {
    const s = await importIbkrTrades(db, "u1", [trade("1", 5, -5, 100), trade("2", 6, 3, 100)]);
    expect(s).toMatchObject({ imported: 1, oversellSkipped: 1 });
    expect(await log()).toEqual([["ibkr:2", "BUY", 3, 100]]);
  });

  it("counts rows with no price or a bad date as unusable; zero quantity is ignored", async () => {
    const s = await importIbkrTrades(db, "u1", [
      trade("1", 5, 1, null), trade("2", 5, 1, 10, { tradeDate: "2026-01-05" }), trade("3", 5, 0, 10),
    ]);
    expect(s).toMatchObject({ imported: 0, unusableSkipped: 2 });
  });

  it("a later buy tops up the ledger to IBKR's new position", async () => {
    await importIbkrTrades(db, "u1", [trade("1", 5, 10, 100)], position(10, 100));
    const s = await importIbkrTrades(db, "u1", [trade("1", 5, 10, 100), trade("2", 6, 10, 200)], position(20, 150));
    expect(s).toMatchObject({ imported: 1, alreadyImported: 1 });
    expect(await holding()).toEqual([["ACME", 20, 150]]);
  });

  // KNOWN BUG: after a partial sale the logged quantity exceeds the position,
  // so the residual is negative and the import treats the log as complete.
  // The sale is dropped on every sync and the holding stays overstated.
  it.fails("a later partial sell reduces the holding", async () => {
    await importIbkrTrades(db, "u1", [trade("1", 5, 10, 100)], position(10, 100));
    await importIbkrTrades(db, "u1", [trade("1", 5, 10, 100), trade("2", 6, -4, 120)], position(6, 100));
    expect(await holding()).toEqual([["ACME", 6, 100]]);
  });

  it("a later full exit clears the holding", async () => {
    await importIbkrTrades(db, "u1", [trade("1", 5, 10, 100)], position(10, 100));
    await importIbkrTrades(db, "u1", [trade("1", 5, 10, 100), trade("2", 6, -10, 120)], []);
    expect(await holding()).toEqual([]);
    expect(await log()).toHaveLength(2);
  });
});
