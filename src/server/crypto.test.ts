import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Outside a worker request scope getCloudflareContext() throws; crypto.ts
// must then fall back to process.env.CREDENTIALS_KEY.
const cfEnv: { CREDENTIALS_KEY?: unknown } = {};
let inWorker = false;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!inWorker) throw new Error("not in a worker request scope");
    return { env: cfEnv };
  },
}));

import { decryptCredentials, encryptCredentials } from "./crypto";

function b64Key(bytes: number, fill = 7): string {
  return Buffer.from(new Uint8Array(bytes).fill(fill)).toString("base64");
}

const KEY_A = b64Key(32, 1);
const KEY_B = b64Key(32, 2);

beforeEach(() => {
  inWorker = false;
  delete cfEnv.CREDENTIALS_KEY;
  process.env.CREDENTIALS_KEY = KEY_A;
});

afterEach(() => {
  delete process.env.CREDENTIALS_KEY;
});

describe("encryptCredentials / decryptCredentials", () => {
  it("round-trips token and queryId", async () => {
    const enc = await encryptCredentials("tok-123-秘密", "987654");
    const dec = await decryptCredentials(enc.iv, enc.encToken, enc.encQueryId);
    expect(dec).toEqual({ token: "tok-123-秘密", queryId: "987654" });
  });

  it("never stores plaintext and packs two 12-byte IVs", async () => {
    const enc = await encryptCredentials("plain-token", "plain-query");
    expect(Buffer.from(enc.iv, "base64")).toHaveLength(24);
    for (const field of [enc.encToken, enc.encQueryId]) {
      expect(Buffer.from(field, "base64").toString("utf8")).not.toContain("plain");
    }
  });

  it("uses a fresh IV per field and per call", async () => {
    const a = await encryptCredentials("same", "same");
    const b = await encryptCredentials("same", "same");
    const ivA = Buffer.from(a.iv, "base64");
    expect(ivA.subarray(0, 12).equals(ivA.subarray(12, 24))).toBe(false);
    expect(a.iv).not.toBe(b.iv);
    expect(a.encToken).not.toBe(b.encToken);
  });

  it("rejects tampered ciphertext (GCM auth tag)", async () => {
    const enc = await encryptCredentials("tok", "qid");
    const bytes = Buffer.from(enc.encToken, "base64");
    bytes[0] = bytes[0]! ^ 0xff;
    await expect(
      decryptCredentials(enc.iv, bytes.toString("base64"), enc.encQueryId),
    ).rejects.toThrow();
  });

  it("rejects ciphertext swapped between fields (IV binding)", async () => {
    const enc = await encryptCredentials("tok", "qid");
    await expect(
      decryptCredentials(enc.iv, enc.encQueryId, enc.encToken),
    ).rejects.toThrow();
  });

  it("cannot decrypt with a different key", async () => {
    const enc = await encryptCredentials("tok", "qid");
    process.env.CREDENTIALS_KEY = KEY_B;
    await expect(
      decryptCredentials(enc.iv, enc.encToken, enc.encQueryId),
    ).rejects.toThrow();
  });

  it("flags a corrupt IV length", async () => {
    const enc = await encryptCredentials("tok", "qid");
    const shortIv = Buffer.from(new Uint8Array(12)).toString("base64");
    await expect(
      decryptCredentials(shortIv, enc.encToken, enc.encQueryId),
    ).rejects.toThrow(/bad IV length/);
  });
});

describe("CREDENTIALS_KEY resolution", () => {
  it("throws a setup hint when no key is configured", async () => {
    delete process.env.CREDENTIALS_KEY;
    await expect(encryptCredentials("t", "q")).rejects.toThrow(
      /CREDENTIALS_KEY is not configured/,
    );
  });

  it("treats an empty key as missing", async () => {
    process.env.CREDENTIALS_KEY = "";
    await expect(encryptCredentials("t", "q")).rejects.toThrow(
      /not configured/,
    );
  });

  it("rejects a key that is not 32 bytes", async () => {
    process.env.CREDENTIALS_KEY = b64Key(16);
    await expect(encryptCredentials("t", "q")).rejects.toThrow(
      /exactly 32 bytes/,
    );
  });

  it("rejects a key that is not base64", async () => {
    process.env.CREDENTIALS_KEY = "!!!not base64!!!";
    await expect(encryptCredentials("t", "q")).rejects.toThrow(
      /not valid base64/,
    );
  });

  it("prefers the worker env secret over process.env", async () => {
    inWorker = true;
    cfEnv.CREDENTIALS_KEY = KEY_B;
    const enc = await encryptCredentials("tok", "qid");
    // Decrypting with only the process.env key (KEY_A) must fail…
    inWorker = false;
    await expect(
      decryptCredentials(enc.iv, enc.encToken, enc.encQueryId),
    ).rejects.toThrow();
    // …and succeed once KEY_B is in effect.
    process.env.CREDENTIALS_KEY = KEY_B;
    await expect(
      decryptCredentials(enc.iv, enc.encToken, enc.encQueryId),
    ).resolves.toEqual({ token: "tok", queryId: "qid" });
  });

  it("falls back to process.env when the worker env has no key", async () => {
    inWorker = true;
    const enc = await encryptCredentials("tok", "qid");
    inWorker = false;
    await expect(
      decryptCredentials(enc.iv, enc.encToken, enc.encQueryId),
    ).resolves.toEqual({ token: "tok", queryId: "qid" });
  });
});
