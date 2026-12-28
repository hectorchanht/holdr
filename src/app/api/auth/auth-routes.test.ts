/**
 * The two auth route handlers on the real D1 stores: the per-IP send limit in
 * front of NextAuth, and the session cookie the 6-digit code leg sets. Only
 * NextAuth itself and the Worker context are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  nextAuth: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));
vi.mock("next-auth", () => ({ default: () => h.nextAuth, getServerSession: async () => null }));
vi.mock("next-auth/providers/email", () => ({
  default: (options: object) => ({ id: "email", type: "email", options }),
}));
vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/db", () => ({ getAuthDb: () => { throw new Error("must use D1"); } }));

import { POST as nextAuthPost } from "./[...nextauth]/route";
import { POST as verifyCode } from "./verify-code/route";
import { createD1Adapter } from "~/server/d1-adapter";
import { d1CodeStore, mintSignInCode, SEND_LIMIT_IP, VERIFY_LIMIT_EMAIL, VERIFY_LIMIT_IP } from "~/server/signin-code";
import { d1Shim, freshSqlite } from "~/server/sqlite-d1.test-util";

const EMAIL = "a@example.com";
let sqlite: DatabaseSync;

beforeEach(() => {
  sqlite = freshSqlite();
  h.env = { DB: d1Shim(sqlite), NEXTAUTH_URL: "https://holdr.lol" };
  h.nextAuth.mockReset().mockImplementation(async (req: Request) => new Response(await req.text()));
});

describe("POST /api/auth/signin/email", () => {
  const ctx = { params: Promise.resolve({ nextauth: ["signin", "email"] }) };
  const send = (headers: Record<string, string>, path = "signin/email", body = `email=${encodeURIComponent(EMAIL)}`) =>
    nextAuthPost(
      new NextRequest(`https://holdr.lol/api/auth/${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body,
      }),
      ctx,
    );

  it("limits sends per IP, before NextAuth runs, without affecting other IPs", async () => {
    const ip = { "cf-connecting-ip": "1.1.1.1" };
    for (let i = 0; i < SEND_LIMIT_IP; i++) expect((await send(ip)).status).toBe(200);
    expect((await send(ip)).status).toBe(429);
    expect(h.nextAuth).toHaveBeenCalledTimes(SEND_LIMIT_IP);
    expect((await send({ "cf-connecting-ip": "2.2.2.2" })).status).toBe(200);
  });

  it("a forged x-forwarded-for cannot dodge the limit behind Cloudflare", async () => {
    for (let i = 0; i < SEND_LIMIT_IP; i++) {
      await send({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": `9.9.9.${i}` });
    }
    expect((await send({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "8.8.8.8" })).status).toBe(429);
  });

  it("leaves the body readable for NextAuth and does not count other auth calls", async () => {
    const ip = { "cf-connecting-ip": "1.1.1.1" };
    expect(await (await send(ip)).text()).toBe("email=a%40example.com");
    for (let i = 0; i < SEND_LIMIT_IP + 1; i++) expect((await send(ip, "signout")).status).toBe(200);
    expect((await send(ip)).status).toBe(200);
  });
});

describe("POST /api/auth/verify-code", () => {
  const post = (body: string) =>
    verifyCode(
      new NextRequest("https://holdr.lol/api/auth/verify-code", {
        method: "POST",
        headers: { "cf-connecting-ip": "1.1.1.1" },
        body,
      }),
    );
  const mint = () => mintSignInCode(d1CodeStore(d1Shim(sqlite)), EMAIL);
  const sessions = () => sqlite.prepare(`SELECT * FROM "Session"`).all().length;

  it("a right code sets a Secure cookie that resolves to the user", async () => {
    const res = await post(JSON.stringify({ email: " A@Example.com ", code: await mint() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, email: EMAIL });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Secure-next-auth\.session-token=.+; HttpOnly; .*; Secure$/);
    const token = decodeURIComponent(/=([^;]+)/.exec(cookie)![1]!);
    const found = await createD1Adapter(d1Shim(sqlite)).getSessionAndUser!(token);
    expect(found?.user.email).toBe(EMAIL);
  });

  it("over plain http the cookie name NextAuth reads there is used", async () => {
    h.env.NEXTAUTH_URL = "http://localhost:3000";
    const res = await post(JSON.stringify({ email: EMAIL, code: await mint() }));
    expect(res.headers.get("set-cookie")).toMatch(/^next-auth\.session-token=/);
  });

  it("a wrong code is a 401 with no cookie and no session", async () => {
    const code = await mint();
    const res = await post(JSON.stringify({ email: EMAIL, code: code === "000000" ? "111111" : "000000" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(sessions()).toBe(0);
  });

  it("guessing across fresh codes is cut off per email, right code included", async () => {
    for (let i = 0; i < VERIFY_LIMIT_EMAIL; i++) {
      const code = await mint(); // a new code resets its own 5-try limit
      expect((await post(JSON.stringify({ email: EMAIL, code: code === "000000" ? "111111" : "000000" }))).status).toBe(401);
    }
    const res = await post(JSON.stringify({ email: EMAIL, code: await mint() }));
    expect(res.status).toBe(429);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(sessions()).toBe(0);
  });

  it("guessing across many emails is cut off per IP", async () => {
    const tryEmail = (i: number) => post(JSON.stringify({ email: `x${i}@example.com`, code: "000000" }));
    for (let i = 0; i < VERIFY_LIMIT_IP; i++) expect((await tryEmail(i)).status).toBe(401);
    expect((await tryEmail(VERIFY_LIMIT_IP)).status).toBe(429);
  });

  it.each(["not json", "{}", '{"email":["a@example.com"],"code":123456}'])("400s on %s", async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(sessions()).toBe(0);
  });
});
