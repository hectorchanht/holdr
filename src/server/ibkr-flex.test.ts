/** IBKR Flex: parsing a statement, waiting for it, and what an error may reveal. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchFlexPositions, fetchFlexWindow, FlexError, parseFlexPositions } from "./ibkr";

const statement = (body: string, account = "U1") =>
  `<FlexStatement accountId="${account}" whenGenerated="20260105;120000">${body}</FlexStatement>`;
const report = (...s: string[]) =>
  `<FlexQueryResponse><FlexStatements count="${s.length}">${s.join("")}</FlexStatements></FlexQueryResponse>`;
const pos = (symbol: string, account = "U1", extra = "") =>
  `<OpenPosition accountId="${account}" symbol="${symbol}" assetCategory="STK" currency="USD" position="-3" markPrice="10.5" ${extra}/>`;
const sent = "<FlexStatementResponse><Status>Success</Status><ReferenceCode>R 1</ReferenceCode></FlexStatementResponse>";
const failed = (code: string, message = "") =>
  `<FlexStatementResponse><Status>Warn</Status><ErrorCode>${code}</ErrorCode><ErrorMessage>${message}</ErrorMessage></FlexStatementResponse>`;

/** Answers each request with the next body; a number is an HTTP status. */
function replies(...queue: (string | number)[]) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    const r = queue.shift();
    if (r === undefined) throw new Error("unexpected request");
    return typeof r === "number" ? new Response("", { status: r }) : new Response(r);
  });
  return urls;
}
const sync = (maxAttempts = 3) => fetchFlexPositions("tok/1", "q", { pollMs: 1, maxAttempts });

afterEach(() => vi.unstubAllGlobals());

describe("parseFlexPositions", () => {
  it("reads positions, trades and cash flows; absent numbers stay null, not 0", () => {
    const r = parseFlexPositions(report(statement(
      `<OpenPositions>${pos("AAPL")}<OpenPosition symbol="NOQTY" position=""/></OpenPositions>` +
      `<Trades><Trade accountId="U1" symbol="AAPL" tradeDate="20260102" quantity="-2" tradePrice="11" ibCommission="-1" commission="-1" fifoPnlRealized="4.5" openCloseIndicator="C" transactionID="77"/><Trade symbol="X" quantity="abc"/></Trades>` +
      `<CashTransactions><CashTransaction type="Dividends" symbol="AAPL" amount="1.25" currency="USD" dateTime="20260103"/><CashTransaction amount="9"/></CashTransactions>`,
    )));
    expect(r.generatedAt).toBe("20260105;120000");
    expect(r.positions).toEqual([{
      accountId: "U1", symbol: "AAPL", description: null, assetCategory: "STK", currency: "USD",
      quantity: -3, markPrice: 10.5, costBasisPrice: null,
    }]);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({
      symbol: "AAPL", quantity: -2, tradePrice: 11, proceeds: null, commission: -1, realizedPnl: 4.5, transactionId: "77",
    });
    expect(r.cashFlows).toMatchObject([{ type: "Dividends", amount: 1.25, symbol: "AAPL" }]);
  });

  it("a query without a section gives an empty list", () => {
    expect(parseFlexPositions(report(statement("")))).toMatchObject({ positions: [], trades: [], cashFlows: [] });
  });

  // KNOWN BUG: only the first <OpenPositions>/<Trades>/<CashTransactions>
  // block is read, and a multi-account query has one per FlexStatement.
  it.fails("reads every account of a multi-account query", () => {
    const r = parseFlexPositions(report(
      statement(`<OpenPositions>${pos("AAPL")}</OpenPositions>`),
      statement(`<OpenPositions>${pos("MSFT", "U2")}</OpenPositions>`, "U2"),
    ));
    expect(r.positions.map((p) => [p.accountId, p.symbol])).toEqual([["U1", "AAPL"], ["U2", "MSFT"]]);
  });

  // KNOWN BUG: attribute values are never XML-unescaped.
  it.fails("decodes XML entities in names", () => {
    const r = parseFlexPositions(report(statement(`<OpenPositions>${pos("T", "U1", 'description="AT&amp;T INC"')}</OpenPositions>`)));
    expect(r.positions[0]!.description).toBe("AT&T INC");
  });
});

describe("fetching a statement", () => {
  it("polls through 1019 with the same reference until the report is ready", async () => {
    const urls = replies(sent, failed("1019"), report(statement(`<OpenPositions>${pos("AAPL")}</OpenPositions>`)));
    expect((await sync()).positions).toHaveLength(1);
    expect(urls).toHaveLength(3);
    expect(urls[0]).toContain("SendRequest?t=tok%2F1&q=q&");
    expect(urls[1]).toContain("GetStatement?t=tok%2F1&q=R%201&");
    expect(urls[2]).toBe(urls[1]);
  });

  it("gives up after maxAttempts instead of returning an empty portfolio", async () => {
    replies(sent, failed("1019"), failed("1019"));
    await expect(sync(2)).rejects.toMatchObject({ code: "1019", message: expect.stringMatching(/took too long/) as string });
  });

  it("other errors while polling stop at once and carry the code", async () => {
    const urls = replies(sent, failed("1015"));
    const err: unknown = await sync().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlexError);
    expect(err).toMatchObject({ code: "1015", message: expect.stringMatching(/expired/i) as string });
    expect(urls).toHaveLength(2);
  });

  it("HTTP failures and unknown codes never include the token", async () => {
    for (const queue of [[503], [sent, 502], [failed("9999", "odd ".repeat(100))]]) {
      replies(...queue);
      const err = (await sync().catch((e: unknown) => e)) as FlexError;
      expect(err).toBeInstanceOf(FlexError);
      expect(err.message).not.toContain("tok");
      expect(err.message.length).toBeLessThan(240);
    }
  });

  it("a rejected backfill window surfaces its code", async () => {
    replies(failed("1018"));
    await expect(fetchFlexWindow("t", "q", "20250101", "20250201")).rejects.toMatchObject({ code: "1018" });
    replies(500);
    await expect(fetchFlexWindow("t", "q", "20250101", "20250201")).rejects.toThrow("HTTP 500");
  });
});
