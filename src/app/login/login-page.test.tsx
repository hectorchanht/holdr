// @vitest-environment jsdom
/** The sign-in page: asking for the email, then typing the 6-digit code from it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ signIn: vi.fn() }));
vi.mock("next-auth/react", async (original) => ({ ...(await original<object>()), signIn: h.signIn }));
import { deferred, field, mount, resetDom, server, submit, type } from "../_components/dom.test-util";
import LoginPage from "./page";

const EMAIL = "Email";
const CODE = "6-digit code from the email";
const fetchMock = vi.fn();
const text = () => document.body.textContent!;
const ask = async (email = " me@example.com ") => {
  await mount(<LoginPage />);
  await type(EMAIL, email);
  await submit(field(EMAIL));
};
const enter = async (code: string) => {
  await type(CODE, code);
  await submit(field(CODE));
};

beforeEach(() => {
  server["auth.emailConfigured"] = () => ({ configured: true });
  h.signIn.mockReset().mockResolvedValue({ ok: true, error: null, url: "/" });
  fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ error: "Too many attempts" }), { status: 429 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => {
  await resetDom();
  vi.unstubAllGlobals();
});

describe("asking for the email", () => {
  it("sends the trimmed address without leaving the page, then asks for the code", async () => {
    await ask();
    expect(h.signIn).toHaveBeenCalledWith("email", { email: "me@example.com", callbackUrl: "/", redirect: false });
    expect(field(CODE)).toBeTruthy();
  });

  it("refuses something that is not an address", async () => {
    await ask("me@example");
    expect(h.signIn).not.toHaveBeenCalled();
    expect(text()).toContain("valid email");
  });

  it.each([
    ["an error", { error: "EmailSignin" }],
    ["the error page", { error: null, url: "/api/auth/error?x" }],
    ["nothing", undefined],
  ])("never says 'check your inbox' when sign-in answers with %s", async (_, answer) => {
    h.signIn.mockResolvedValue(answer);
    await ask();
    expect(text()).toContain("Couldn't send");
    expect(text()).not.toContain("Check your inbox");
  });

  it("says so, and sends nothing, when the server has no email set up", async () => {
    server["auth.emailConfigured"] = () => ({ configured: false });
    await ask();
    expect(text()).toContain("isn't set up");
    expect(h.signIn).not.toHaveBeenCalled();
  });

  it("a double submit sends one email", async () => {
    const reply = deferred<object>();
    h.signIn.mockReturnValue(reply.promise);
    await ask();
    await submit(field(EMAIL));
    expect(h.signIn).toHaveBeenCalledTimes(1);
    reply.resolve({});
  });
});

describe("typing the code", () => {
  it("posts the address and code, and shows the server's reason on refusal", async () => {
    await ask();
    await enter("123456");
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/auth/verify-code");
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)).toEqual({ email: "me@example.com", code: "123456" });
    expect(text()).toContain("Too many attempts");
  });

  it("does not spend an attempt on a short code", async () => {
    await ask();
    await enter("12345");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a lost connection leaves the form usable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await ask();
    await enter("123456");
    expect(text()).toContain("please try again");
    await submit(field(CODE));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // KNOWN BUG: the box keeps the first 6 characters before trimming, so a code
  // copied with a leading space loses its last digit and the button stays dead.
  it.fails("accepts a code pasted with a leading space", async () => {
    await ask();
    await enter(" 123456");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
