import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { sendPush, vapidKeys } from "./push";

const MESSAGE = { title: "🔔 AAPL hit $100", body: "Now $150", url: "https://holdr.lol/" };
const fetchMock = vi.fn();
let browser: ReturnType<typeof createECDH>;
let auth: Buffer;
let vapidPublic: Buffer;
let sub: { endpoint: string; p256dh: string; auth: string };

beforeEach(() => {
  // Throwaway keys, made per test: the server's pair and the browser's.
  const server = createECDH("prime256v1");
  vapidPublic = server.generateKeys();
  vi.stubEnv("VAPID_PRIVATE_KEY", server.getPrivateKey().toString("base64url"));
  browser = createECDH("prime256v1");
  auth = randomBytes(16);
  sub = {
    endpoint: "https://push.example.com/send/abc",
    p256dh: browser.generateKeys().toString("base64url"),
    auth: auth.toString("base64url"),
  };
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 201 }));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sent = () => fetchMock.mock.calls[0]![1] as { headers: Record<string, string>; body: Uint8Array };

function sentJwt(): string {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(sent().headers.authorization!);
  expect(m?.[2]).toBe(vapidPublic.toString("base64url"));
  return m![1]!;
}

/** What the browser does with the body (RFC 8188 + RFC 8291). */
function decrypt(body: Uint8Array): string {
  const b = Buffer.from(body);
  const salt = b.subarray(0, 16);
  const sender = b.subarray(21, 21 + b[20]!);
  const cipher = b.subarray(21 + b[20]!);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), browser.getPublicKey(), sender]);
  const ikm = Buffer.from(hkdfSync("sha256", browser.computeSecret(sender), auth, info, 32));
  const key = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12));
  const d = createDecipheriv("aes-128-gcm", key, nonce);
  d.setAuthTag(cipher.subarray(-16));
  const plain = Buffer.concat([d.update(cipher.subarray(0, -16)), d.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString();
}

describe("sendPush", () => {
  it("posts to the endpoint with a VAPID JWT scoped to the push service origin", async () => {
    expect(await sendPush(sub, MESSAGE)).toBe("sent");
    expect(fetchMock.mock.calls[0]![0]).toBe(sub.endpoint);
    const [header, payload] = sentJwt()
      .split(".").slice(0, 2)
      .map((p) => JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>);
    expect(header).toEqual({ alg: "ES256", typ: "JWT" });
    expect(payload!.aud).toBe("https://push.example.com");
    // Push services reject an exp more than 24h ahead.
    const ttl = (payload!.exp as number) - Date.now() / 1000;
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(24 * 3600);
  });

  it("signs the JWT so the push service can verify it", async () => {
    await sendPush(sub, MESSAGE);
    const [h, p, sig] = sentJwt().split(".");
    const key = await crypto.subtle.importKey(
      "raw", new Uint8Array(vapidPublic), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"],
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(sig!, "base64url"), new TextEncoder().encode(`${h}.${p}`),
    );
    expect(ok).toBe(true);
  });

  it("encrypts the message so that this browser, and only it, can read it", async () => {
    await sendPush(sub, MESSAGE);
    expect(sent().headers["content-encoding"]).toBe("aes128gcm");
    expect(JSON.parse(decrypt(sent().body))).toEqual(MESSAGE);
    expect(Buffer.from(sent().body).toString()).not.toContain("AAPL");
  });

  it.each([[404, "gone"], [410, "gone"], [400, "failed"], [403, "failed"], [429, "failed"], [503, "failed"]])(
    "HTTP %i means %s",
    async (status, result) => {
      fetchMock.mockResolvedValue(new Response(null, { status }));
      expect(await sendPush(sub, MESSAGE)).toBe(result);
    },
  );

  it("reports a failure instead of throwing on a network error or a bad subscription", async () => {
    fetchMock.mockRejectedValue(new Error("down"));
    expect(await sendPush(sub, MESSAGE)).toBe("failed");
    expect(await sendPush({ ...sub, endpoint: "not a url" }, MESSAGE)).toBe("failed");
    expect(await sendPush({ ...sub, p256dh: "p" }, MESSAGE)).toBe("failed");
  });

  it("sends nothing when the VAPID key is missing", async () => {
    vi.stubEnv("VAPID_PRIVATE_KEY", "");
    expect(vapidKeys()).toBeNull();
    expect(await sendPush(sub, MESSAGE)).toBe("failed");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
