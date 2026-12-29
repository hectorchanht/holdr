/** Import BEFORE ./auth: the edges of getAuthOptions() that no email test needs. */
import { vi } from "vitest";

// next-auth's EmailProvider wrapper requires nodemailer (absent on Workers);
// it only stores our options, so keep the shape and pass them through.
vi.mock("next-auth/providers/email", () => ({
  default: (options: object) => ({ id: "email", type: "email", options }),
}));
vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/d1-adapter", () => ({ getAdapter: () => undefined }));
vi.mock("~/server/db", () => ({ getAuthDb: () => ({}) }));
