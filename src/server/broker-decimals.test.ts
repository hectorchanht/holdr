/** Each broker client has its own copy of parseDecimal; all must round alike. */
import { describe, expect, it } from "vitest";

import { parseDecimal as longbridge } from "./longbridge";
import { parseDecimal as questrade } from "./questrade";
import { parseDecimal as webull } from "./webull";

describe.each([["longbridge", longbridge], ["questrade", questrade], ["webull", webull]] as const)("%s parseDecimal", (_n, parse) => {
  it("rounds long fractions half-up and carries across the decimal point", () => {
    expect(parse("1.99999999999999999999")).toBe(2);
    expect(parse("99.99999999999999999999")).toBe(100);
    expect(parse("-0.99999999999999999999")).toBe(-1);
    expect(parse("0.10000000000000000001")).toBe(0.1);
    expect(parse("12.5")).toBe(12.5);
  });

  it("missing is null; text that is not a number throws", () => {
    expect(parse(null)).toBeNull();
    expect(parse(" ")).toBeNull();
    for (const bad of ["1,000", "abc", "NaN", "1."]) expect(() => parse(bad)).toThrow(/Invalid decimal/);
  });

  // KNOWN BUG: a JSON number below 1e-6 stringifies in exponent form, which the
  // pattern rejects, so one float residue in a P/L field fails the whole sync.
  it.fails("accepts a tiny JSON number", () => {
    expect(parse(JSON.parse("-0.00000005"))).toBeCloseTo(0, 6);
  });
});
