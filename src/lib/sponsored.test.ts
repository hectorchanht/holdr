/** Supporter and sponsored-strip flags: what a tip unlocks, and what it must not. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  REFERRAL_LINKS, SPONSORED_HIDDEN_EVENT, SUPPORTER_EVENT, TIP_JAR_URL, isSupporter, readSponsoredHidden,
  readStoredLicenseKey, readSupporter, writeSponsoredHidden, writeStoredLicenseKey, writeSupporter,
} from "./sponsored";

let events: string[];
const storage = (over: object = {}) => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    ...over,
  };
};
beforeEach(() => {
  events = [];
  vi.stubGlobal("window", { dispatchEvent: (e: Event) => events.push(e.type) });
  vi.stubGlobal("localStorage", storage());
});
afterEach(() => vi.unstubAllGlobals());

describe("links", () => {
  it("drops empty partner URLs and marks the rest as sponsored https links", () => {
    expect(TIP_JAR_URL).toMatch(/^https:\/\//);
    expect(REFERRAL_LINKS.length).toBeGreaterThan(0);
    for (const l of REFERRAL_LINKS) {
      expect(l.href).toMatch(/^https:\/\//);
      expect(l.rel).toBe("noopener sponsored");
    }
  });
});

describe("flags", () => {
  it("becoming a supporter does not hide the strip", () => {
    writeSupporter(true);
    expect([readSupporter(), isSupporter(), readSponsoredHidden()]).toEqual([true, true, false]);
    writeSponsoredHidden(true);
    expect(readSponsoredHidden()).toBe(true);
    writeSponsoredHidden(false);
    writeSupporter(false);
    expect([readSupporter(), readSponsoredHidden()]).toEqual([false, false]);
    expect(events).toEqual([SUPPORTER_EVENT, SPONSORED_HIDDEN_EVENT, SPONSORED_HIDDEN_EVENT, SUPPORTER_EVENT]);
  });

  it("remembers the license key; blank counts as none", () => {
    expect(readStoredLicenseKey()).toBeNull();
    writeStoredLicenseKey("");
    expect(readStoredLicenseKey()).toBeNull();
    writeStoredLicenseKey("K-1");
    expect(readStoredLicenseKey()).toBe("K-1");
  });

  it("blocked storage reads as off and never throws, but listeners still hear", () => {
    const boom = () => { throw new Error("denied"); };
    vi.stubGlobal("localStorage", storage({ getItem: boom, setItem: boom, removeItem: boom }));
    writeSupporter(true);
    writeSponsoredHidden(true);
    writeStoredLicenseKey("K");
    expect([readSupporter(), readSponsoredHidden(), readStoredLicenseKey()]).toEqual([false, false, null]);
    expect(events).toEqual([SUPPORTER_EVENT, SPONSORED_HIDDEN_EVENT]);
  });

  it("is false during server rendering", () => {
    writeSupporter(true);
    vi.stubGlobal("window", undefined);
    expect(isSupporter()).toBe(false);
  });
});
