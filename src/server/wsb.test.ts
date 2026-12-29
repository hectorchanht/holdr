/** Flair verdicts: FIFO realised P/L and holding time from the trade log. */
import { beforeEach, describe, expect, it } from "vitest";

import { createD1Db, type AppDb } from "./d1db";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";
import { computeFlair } from "./wsb";

let db: AppDb;
beforeEach(() => {
  db = createD1Db(d1Shim(freshSqlite("u1")));
});

const add = (type: "BUY" | "SELL", quantity: number, price: number, daysAgo: number, fees = 0) =>
  db.transaction.create({
    data: { userId: "u1", symbol: "GME", type, quantity, price, fees, executedAt: new Date(Date.now() - daysAgo * 86_400_000 - 60_000), source: "manual" },
  });
const flair = async () => (await computeFlair(db, "u1", ["gme"])).GME;

describe("computeFlair", () => {
  it("gives nothing for a symbol with no buys", async () => {
    expect(await computeFlair(db, "u1", [])).toEqual({});
    expect(await flair()).toBeUndefined();
  });

  it("never sold: neutral at first, diamond from 90 days", async () => {
    await add("BUY", 1, 100, 89);
    expect(await flair()).toMatchObject({ badge: "neutral", holdDays: 89, realizedPnl: null });
    await add("BUY", 1, 100, 90);
    expect(await flair()).toMatchObject({ badge: "diamond", holdDays: 90, buys: 2 });
  });

  it("buying 5%+ under the average cost earns diamond early; a smaller dip does not", async () => {
    await add("BUY", 1, 100, 5);
    await add("BUY", 1, 96, 4);
    expect((await flair())?.badge).toBe("neutral");
    await add("BUY", 1, 90, 3);
    expect(await flair()).toMatchObject({ badge: "diamond", detail: expect.stringContaining("bought the dip") as string });
  });

  it("matches sells to the oldest lots and takes off the sell fee", async () => {
    await add("BUY", 10, 10, 200);
    await add("BUY", 10, 30, 100);
    await add("SELL", 15, 40, 50, 5);
    // 10×(40−10) + 5×(40−30) − 5; held (10×150 + 5×50) / 15 days
    const f = await flair();
    expect(f?.realizedPnl).toBeCloseTo(345);
    expect(f?.avgSellHoldDays).toBeCloseTo(1750 / 15);
    expect(f?.badge).toBe("diamond");
  });

  it("a loss, or a flip inside two weeks, is paper hands", async () => {
    await add("BUY", 10, 100, 300);
    await add("SELL", 5, 90, 10);
    expect(await flair()).toMatchObject({ badge: "paper", realizedPnl: -50 });
    db = createD1Db(d1Shim(freshSqlite("u1")));
    await add("BUY", 10, 100, 300);
    await add("SELL", 10, 150, 295);
    expect(await flair()).toMatchObject({ badge: "paper", detail: "flipped in ~5d on average" });
  });

  it("counts only the matched part of an oversell", async () => {
    await add("BUY", 5, 10, 100);
    await add("SELL", 10, 20, 50, 4);
    expect((await flair())?.realizedPnl).toBeCloseTo(48);
  });
});
