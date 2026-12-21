/** Failure paths of the two Resend senders: sign-in email and alert email. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  allowed: true,
  mint: vi.fn(async () => "042917"),
  hit: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));
vi.mock("next-auth/providers/email", () => ({
  default: (options: object) => ({ id: "email", type: "email", options }),
}));
vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/d1-adapter", () => ({ getAdapter: () => undefined }));
vi.mock("~/server/db", () => ({ getAuthDb: () => ({}) }));
vi.mock("~/server/signin-code", async (orig) => ({
  ...(await orig<typeof SigninCode>()),
  prismaCodeStore: () => ({ hitRateLimit: async (key: string) => { h.hit(key); return h.allowed; } }),
  mintSignInCode: h.mint,
}));

import type * as SigninCode from "./signin-code";
import { getAuthOptions, isEmailConfigured } from "./auth";
import { sendEmail } from "./mail";

const KEY = "re_secret_key";
const fetchMock = vi.fn();
const signIn = () => {
  const p = getAuthOptions().providers.find((x) => x.id === "email") as unknown as {
    options: { sendVerificationRequest: (p: unknown) => Promise<void> };
  };
  return p.options.sendVerificationRequest({ identifier: "a@example.com", url: "https://holdr.lol/x", provider: {} });
};
const alert = () => sendEmail({ to: "a@example.com", subject: "s", text: "t" });

beforeEach(() => {
  h.env = { RESEND_API_KEY: KEY };
  h.allowed = true;
  h.mint.mockClear();
  h.hit.mockClear();
  fetchMock.mockReset().mockImplementation(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("EMAIL_FROM", "");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each([["sign-in", signIn], ["alert", alert]])("%s email", (_name, send) => {
  it("sends with the Worker secret, from the default sender", async () => {
    await send();
    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(init.body)).toMatchObject({ from: "Holdr <login@holdr.lol>", to: ["a@example.com"] });
  });

  it("throws without a key and sends nothing", async () => {
    h.env = {};
    expect(isEmailConfigured()).toBe(false);
    await expect(send()).rejects.toThrow(/not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces a Resend rejection without the API key", async () => {
    fetchMock.mockImplementation(async () => new Response("domain not verified", { status: 403 }));
    const err = await send().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/403.*domain not verified/);
    expect(err?.message).not.toContain(KEY);
  });
});

it("a rate-limited sign-in mints no code, so the last emailed one stays valid", async () => {
  h.allowed = false;
  await expect(signIn()).rejects.toThrow(/Too many/);
  expect(h.hit).toHaveBeenCalledWith("send:email:a@example.com");
  expect(h.mint).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
