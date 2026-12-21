import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "./route";

const fetchMock = vi.fn();
const post = async (body: string) =>
  (await POST(new Request("https://holdr.test/api/verify-tip", { method: "POST", body }))).json() as Promise<unknown>;
const verify = (licenseKey: unknown) => post(JSON.stringify({ licenseKey }));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("POST /api/verify-tip", () => {
  it("rejects malformed, empty, non-string and oversized keys without calling Gumroad", async () => {
    expect(await post("not json")).toEqual({ ok: false });
    for (const k of ["", "   ", 42, null, "x".repeat(201)]) expect(await verify(k)).toEqual({ ok: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a valid licence, trimmed, and never grants admin", async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true, purchase: { refunded: false } }));
    expect(await verify("  KEY-1 ")).toEqual({ ok: true });
    const body = new URLSearchParams((fetchMock.mock.calls[0]![1] as { body: string }).body);
    expect(Object.fromEntries(body)).toEqual({ product_permalink: "holdr-tip", license_key: "KEY-1" });
  });

  it.each([
    ["refunded", { success: true, purchase: { refunded: true } }],
    ["charged back", { success: true, purchase: { chargebacked: true } }],
    ["unsuccessful", { success: false }],
    ["truthy but not true", { success: "true" }],
  ])("rejects a %s purchase", async (_n, payload) => {
    fetchMock.mockResolvedValue(Response.json(payload));
    expect(await verify("KEY-1")).toEqual({ ok: false });
  });

  it("fails closed on an HTTP error, bad JSON or a network error", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ success: true }, { status: 500 }));
    fetchMock.mockResolvedValueOnce(new Response("<html>"));
    fetchMock.mockRejectedValueOnce(new Error("timeout"));
    for (let i = 0; i < 3; i++) expect(await verify("KEY-1")).toEqual({ ok: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
