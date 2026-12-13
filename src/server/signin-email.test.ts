/**
 * Seam test (conv-467, Dawn-App-Playbook §E): the sign-in email Holdr actually
 * sends carries the magic link AND the 6-digit code in the same email — in the
 * HTML (code as visible text, link as an href) and in the plain-text part.
 *
 * Drives the REAL NextAuth EmailProvider.sendVerificationRequest from
 * getAuthOptions(); only the edges are stubbed (worker context, DB, code mint,
 * Resend fetch), and the Resend payload is what gets checked.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const CODE = "042917";
const LINK =
  "https://holdr.lol/api/auth/callback/email?callbackUrl=https%3A%2F%2Fholdr.lol&token=deadbeef&email=a%40b.co";

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("not in a worker request scope");
  },
}));
// next-auth's EmailProvider wrapper requires nodemailer (absent on Workers);
// it only stores our options, so keep the shape and pass them through.
vi.mock("next-auth/providers/email", () => ({
  default: (options: object) => ({ id: "email", type: "email", options }),
}));
vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/d1-adapter", () => ({ getAdapter: () => undefined }));
vi.mock("~/server/db", () => ({ getAuthDb: () => ({}) }));
vi.mock("~/server/signin-code", async (orig) => ({
  ...(await orig<typeof import("~/server/signin-code")>()),
  prismaCodeStore: () => ({ hitRateLimit: async () => true }),
  mintSignInCode: async () => CODE,
}));

// Same rule as @dawn-studio/auth checkSignInPair (>= 0.2.3). Inlined until
// 0.2.3 is on npm (Holdr pins ^0.2.1); swap for the import then.
function checkSignInPair(
  mail: { html: string; text: string },
  { link, code }: { link: string; code: string },
): string[] {
  const v: string[] = [];
  if (!/^\d{6}$/.test(code)) v.push("pair: code is not 6 digits");
  const visible = mail.html
    .replace(/<head>[\s\S]*?<\/head>/i, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ");
  const hrefs = [...mail.html.matchAll(/href="([^"]*)"/gi)].map((m) =>
    m[1]!.replace(/&amp;/g, "&"),
  );
  const has = (hay: string) => new RegExp(`(^|\\D)${code}(\\D|$)`).test(hay);
  if (!has(visible)) v.push("pair: HTML lacks the sign-in code");
  if (!hrefs.includes(link)) v.push("pair: HTML lacks the magic link");
  if (!has(mail.text)) v.push("pair: plain text lacks the sign-in code");
  if (!mail.text.includes(link)) v.push("pair: plain text lacks the magic link");
  return v;
}

type Sent = { subject: string; html: string; text: string; to: string[] };

async function sendAndCapture(): Promise<Sent> {
  const { getAuthOptions } = await import("~/server/auth");
  const email = getAuthOptions().providers.find((p) => p.id === "email") as {
    options: { sendVerificationRequest: (p: unknown) => Promise<void> };
  };
  let sent: Sent | null = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      sent = JSON.parse(init.body) as Sent;
      return new Response("{}", { status: 200 });
    }),
  );
  await email.options.sendVerificationRequest({
    identifier: "a@b.co",
    url: LINK,
    provider: { from: "Holdr <login@holdr.lol>" },
  });
  expect(sent).not.toBeNull();
  return sent!;
}

beforeAll(() => {
  process.env.RESEND_API_KEY = "re_test_dummy";
  process.env.SKIP_ENV_VALIDATION ??= "1";
});
afterEach(() => vi.unstubAllGlobals());

describe("Holdr sign-in email — magic link + code in one email", () => {
  it("the sent email carries both, in HTML and plain text", async () => {
    const mail = await sendAndCapture();
    expect(mail.to).toEqual(["a@b.co"]);
    expect(checkSignInPair(mail, { link: LINK, code: CODE })).toEqual([]);
  });

  it("the check fails a link-only and a code-only mail (guards the checker)", async () => {
    const mail = await sendAndCapture();
    const linkOnly = {
      html: mail.html.split(CODE).join(""),
      text: mail.text.split(CODE).join(""),
    };
    expect(checkSignInPair(linkOnly, { link: LINK, code: CODE })).toContain(
      "pair: HTML lacks the sign-in code",
    );
    const esc = LINK.replace(/&/g, "&amp;");
    const codeOnly = {
      html: mail.html.split(esc).join("https://holdr.lol/"),
      text: mail.text.split(LINK).join(""),
    };
    expect(checkSignInPair(codeOnly, { link: LINK, code: CODE })).toContain(
      "pair: plain text lacks the magic link",
    );
  });
});
