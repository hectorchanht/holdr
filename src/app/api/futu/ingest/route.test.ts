import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  findFirst: vi.fn(),
  update: vi.fn(),
  ingest: vi.fn(),
  safeParse: vi.fn(),
}));

vi.mock("~/server/db", () => ({
  getDb: () => ({ syncToken: { findFirst: h.findFirst, update: h.update } }),
}));
vi.mock("~/server/futu", () => ({
  FUTU_INGEST_SCOPE: "futu:ingest",
  futuIngestSchema: { safeParse: h.safeParse },
  ingestFutuPayload: h.ingest,
  sha256Hex: async (s: string) => `hash(${s})`,
}));

import { POST } from "./route";

const GOOD_ROW = {
  id: "tok1",
  userId: "user-1",
  scope: "futu:ingest",
  revokedAt: null,
};

function req(body: string, auth?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth !== undefined) headers.authorization = auth;
  return new Request("https://holdr.test/api/futu/ingest", {
    method: "POST",
    headers,
    body,
  });
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h.findFirst.mockReset().mockResolvedValue(GOOD_ROW);
  h.update.mockReset().mockResolvedValue({});
  h.ingest.mockReset().mockResolvedValue({ accounts: 1, positions: 2, trades: 3 });
  h.safeParse.mockReset().mockImplementation((d: unknown) => ({ success: true, data: d }));
});

describe("POST /api/futu/ingest auth", () => {
  it.each([
    ["no header", undefined],
    ["non-bearer scheme", "Basic abc"],
    ["empty bearer", "Bearer    "],
  ])("401 on %s without touching the DB", async (_name, auth) => {
    const res = await POST(req("{}", auth));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it("looks the token up by its hash only", async () => {
    await POST(req("{}", "Bearer  secret-token "));
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { tokenHash: "hash(secret-token)" },
    });
  });

  it.each([
    ["unknown token", null],
    ["revoked token", { ...GOOD_ROW, revokedAt: new Date() }],
    ["wrong scope", { ...GOOD_ROW, scope: "other:scope" }],
  ])("401 on %s, no ingest", async (_name, row) => {
    h.findFirst.mockResolvedValue(row);
    const res = await POST(req("{}", "Bearer t"));
    expect(res.status).toBe(401);
    expect(h.ingest).not.toHaveBeenCalled();
  });

  it("503 when the token table is unavailable", async () => {
    h.findFirst.mockRejectedValue(new Error("no such table: SyncToken"));
    const res = await POST(req("{}", "Bearer t"));
    expect(res.status).toBe(503);
  });
});

describe("POST /api/futu/ingest body handling", () => {
  it("413 on an oversized body before parsing", async () => {
    const res = await POST(req("x".repeat(2_000_001), "Bearer t"));
    expect(res.status).toBe(413);
    expect(h.safeParse).not.toHaveBeenCalled();
  });

  it("400 on invalid JSON", async () => {
    const res = await POST(req("{not json", "Bearer t"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid JSON" });
  });

  it("400 with the first schema issue on an invalid payload", async () => {
    h.safeParse.mockReturnValue({
      success: false,
      error: { issues: [{ path: ["positions", 0, "qty"], message: "Expected number" }] },
    });
    const res = await POST(req("{}", "Bearer t"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid payload",
      detail: "positions.0.qty: Expected number",
    });
    expect(h.ingest).not.toHaveBeenCalled();
  });

  it("500 (no detail leaked) when ingest throws", async () => {
    h.ingest.mockRejectedValue(new Error("D1 constraint failed: secret detail"));
    const res = await POST(req("{}", "Bearer t"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "ingest failed" });
  });
});

describe("POST /api/futu/ingest success", () => {
  it("writes only to the token owner's userId and returns the summary", async () => {
    const payload = { accounts: [{ id: "a" }], userId: "attacker" };
    const res = await POST(req(JSON.stringify(payload), "Bearer t"));
    expect(res.status).toBe(200);
    expect(h.ingest).toHaveBeenCalledWith(expect.anything(), "user-1", payload);
    expect(await res.json()).toEqual({ ok: true, accounts: 1, positions: 2, trades: 3 });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: "tok1" },
      data: { lastUsedAt: expect.any(Date) as unknown },
    });
  });

  it("still succeeds when recording lastUsedAt fails", async () => {
    h.update.mockRejectedValue(new Error("write failed"));
    const res = await POST(req("{}", "Bearer t"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });
});
