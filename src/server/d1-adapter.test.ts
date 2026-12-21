/** The sign-in adapter production uses (raw D1 SQL), on the real schema. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import type { Adapter } from "next-auth/adapters";

vi.mock("~/server/db", () => ({ getAuthDb: () => null }));

import { createD1Adapter } from "./d1-adapter";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let sqlite: DatabaseSync;
let a: Required<Adapter>;
const EXPIRES = new Date("2099-01-02T03:04:05.000Z");
const newUser = (email: string) => a.createUser({ email, emailVerified: null } as never);

beforeEach(() => {
  sqlite = freshSqlite();
  a = createD1Adapter(d1Shim(sqlite)) as Required<Adapter>;
});

describe("createD1Adapter users", () => {
  it("round-trips a user by id and email, with null for unknown ones", async () => {
    const verified = new Date("2026-01-01T00:00:00.000Z");
    const u = await a.createUser({ email: "a@example.com", emailVerified: verified, name: "A" } as never);
    expect(await a.getUser(u.id)).toEqual({
      id: u.id, email: "a@example.com", emailVerified: verified, name: "A", image: null,
    });
    expect((await a.getUserByEmail("a@example.com"))?.id).toBe(u.id);
    expect(await a.getUser("nope")).toBeNull();
    expect(await a.getUserByEmail("b@example.com")).toBeNull();
  });

  it("updateUser keeps the fields it was not given and touches only that user", async () => {
    const u = await a.createUser({ email: "a@example.com", emailVerified: null, name: "A" } as never);
    const other = await newUser("b@example.com");
    await a.updateUser({ id: u.id, emailVerified: EXPIRES });
    expect(await a.getUser(u.id)).toMatchObject({ name: "A", email: "a@example.com", emailVerified: EXPIRES });
    expect((await a.getUser(other.id))?.emailVerified).toBeNull();
    await expect(a.updateUser({ id: "nope" })).rejects.toThrow(/not found/);
  });

  it("finds a user by linked account, matching provider AND account id", async () => {
    const u = await newUser("a@example.com");
    await a.linkAccount({
      userId: u.id, type: "oauth", provider: "discord", providerAccountId: "1",
    } as never);
    expect((await a.getUserByAccount({ provider: "discord", providerAccountId: "1" }))?.id).toBe(u.id);
    expect(await a.getUserByAccount({ provider: "github", providerAccountId: "1" })).toBeNull();
    expect(await a.getUserByAccount({ provider: "discord", providerAccountId: "2" })).toBeNull();
  });
});

describe("createD1Adapter sessions", () => {
  it("returns the session with its own user, and nothing after delete", async () => {
    const u = await newUser("a@example.com");
    const v = await newUser("b@example.com");
    await a.createSession({ sessionToken: "s1", userId: u.id, expires: EXPIRES });
    await a.createSession({ sessionToken: "s2", userId: v.id, expires: EXPIRES });
    expect(await a.getSessionAndUser("s1")).toMatchObject({
      session: { sessionToken: "s1", userId: u.id, expires: EXPIRES },
      user: { id: u.id, email: "a@example.com" },
    });
    await a.deleteSession("s1");
    expect(await a.getSessionAndUser("s1")).toBeNull();
    expect((await a.getSessionAndUser("s2"))?.user.id).toBe(v.id);
  });

  it("updateSession extends the expiry and ignores unknown tokens", async () => {
    const u = await newUser("a@example.com");
    await a.createSession({ sessionToken: "s1", userId: u.id, expires: new Date("2026-01-01") });
    await a.updateSession({ sessionToken: "s1", expires: EXPIRES });
    expect((await a.getSessionAndUser("s1"))?.session).toEqual({
      sessionToken: "s1", userId: u.id, expires: EXPIRES,
    });
    expect(await a.updateSession({ sessionToken: "nope", expires: EXPIRES })).toBeNull();
  });
});

describe("createD1Adapter verification tokens", () => {
  const token = { identifier: "a@example.com", token: "hash", expires: EXPIRES };

  it("works exactly once, and only for its own identifier", async () => {
    await a.createVerificationToken(token);
    expect(await a.useVerificationToken({ identifier: "b@example.com", token: "hash" })).toBeNull();
    expect(await a.useVerificationToken({ identifier: "a@example.com", token: "hash" })).toEqual(token);
    expect(await a.useVerificationToken({ identifier: "a@example.com", token: "hash" })).toBeNull();
  });

  it("still signs in when the SignInCode table is missing", async () => {
    sqlite.exec(`DROP TABLE IF EXISTS "SignInCode"`);
    await a.createVerificationToken(token);
    expect(await a.useVerificationToken({ identifier: "a@example.com", token: "hash" })).toEqual(token);
  });
});
