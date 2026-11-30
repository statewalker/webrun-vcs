import { describe, expect, it } from "vitest";

import {
  parseGitBool,
  parseGitInt,
  parseGitIntWithReason,
  parseGitUlong,
} from "../../src/encoding/index.js";

describe("parseGitBool (git_config_bool)", () => {
  it("a key with no `=` (the boolean true) is true; an empty value is false", () => {
    expect(parseGitBool(true)).toBe(true);
    expect(parseGitBool(false)).toBe(false);
    expect(parseGitBool("")).toBe(false);
  });

  it("the spellings in any case", () => {
    for (const text of ["true", "TRUE", "Yes", "on"]) expect(parseGitBool(text)).toBe(true);
    for (const text of ["false", "No", "OFF"]) expect(parseGitBool(text)).toBe(false);
  });

  it("integers as git_parse_int reads them: base 0, a unit, leading blanks", () => {
    expect(parseGitBool(0)).toBe(false);
    expect(parseGitBool(2)).toBe(true);
    expect(parseGitBool("1")).toBe(true);
    expect(parseGitBool("0")).toBe(false);
    expect(parseGitBool("-0")).toBe(false);
    expect(parseGitBool("+3")).toBe(true);
    expect(parseGitBool("0x10")).toBe(true);
    expect(parseGitBool("0x0")).toBe(false);
    expect(parseGitBool("010")).toBe(true);
    expect(parseGitBool("1k")).toBe(true);
    expect(parseGitBool("0G")).toBe(false);
    expect(parseGitBool(" 1")).toBe(true);
  });

  it("anything else is not a boolean (git refuses it)", () => {
    for (const text of [" true", "true ", "1 ", "09", "0x", "1x", "maybe", "1.5"]) {
      expect(parseGitBool(text)).toBeUndefined();
    }
    expect(parseGitBool(undefined)).toBeUndefined();
    expect(parseGitBool(null)).toBeUndefined();
    expect(parseGitBool(Number.NaN)).toBeUndefined();
  });

  it("an integer must fit git's int, with its unit (git_parse_int: ERANGE)", () => {
    for (const text of [
      "2147483648",
      "-2147483649",
      "4294967296",
      "0x80000000",
      "020000000000",
      "2g",
      "2048m",
      "2097152k",
      "9223372036854775807",
      "99999999999999999999999",
    ]) {
      expect([text, parseGitBool(text)]).toEqual([text, undefined]);
    }
    expect(parseGitBool(1.5)).toBeUndefined();
    expect(parseGitBool(2147483648)).toBeUndefined();
    expect(parseGitBool(-2147483649)).toBeUndefined();
    // INT_MIN fits an int: git 2.5x accepts it (2.43 refused it, an off-by-one since fixed)
    expect(parseGitBool(-2147483648)).toBe(true);
    expect(parseGitBool("-2147483648")).toBe(true);
    expect(parseGitBool(Number.POSITIVE_INFINITY)).toBeUndefined();
    for (const text of ["2147483647", "-2147483647", "1g", "0x7fffffff", "017777777777"]) {
      expect([text, parseGitBool(text)]).toEqual([text, true]);
    }
    expect(parseGitBool(2147483647)).toBe(true);
    expect(parseGitBool(-2147483647)).toBe(true);
    expect(parseGitBool("0g")).toBe(false);
  });
});

describe("parseGitInt", () => {
  it("reads integers as git_parse_int: units, hex, octal, a sign", () => {
    expect(parseGitInt("6700")).toBe(6700);
    expect(parseGitInt("1k")).toBe(1024);
    expect(parseGitInt("2M")).toBe(2 * 1024 * 1024);
    expect(parseGitInt("0x10")).toBe(16);
    expect(parseGitInt("010")).toBe(8);
    expect(parseGitInt(" -5")).toBe(-5);
    expect(parseGitInt(50)).toBe(50);
  });

  it("refuses what git dies on", () => {
    expect(parseGitInt("lots")).toBeUndefined();
    expect(parseGitInt("")).toBeUndefined();
    expect(parseGitInt(true)).toBeUndefined();
    expect(parseGitInt("2g")).toBeUndefined();
    expect(parseGitInt("09")).toBeUndefined();
    expect(parseGitInt("1.5")).toBeUndefined();
  });
});

describe("parseGitUlong", () => {
  it("reads git's unsigned long: units past 2 GiB, signs and overflow refused", () => {
    expect(parseGitUlong("4g")).toBe(4 * 1024 * 1024 * 1024);
    expect(parseGitUlong("0")).toBe(0);
    expect(parseGitUlong("0x10k")).toBe(16 * 1024);
    expect(parseGitUlong("-1")).toBe("invalid unit");
    expect(parseGitUlong("+1")).toBe(1);
    expect(parseGitUlong("lots")).toBe("invalid unit");
    expect(parseGitUlong(undefined)).toBe("invalid unit");
    expect(parseGitUlong("99999999999g")).toBe("out of range");
    expect(parseGitUlong("18446744073709551615")).toBe(2 ** 64);
  });
});

describe("strtoimax/strtoumax's ERANGE before the unit (statewalker/webrun-vcs#661)", () => {
  it("parseGitUlong: digits overflowing uintmax_t are out of range whatever the suffix", () => {
    // decimal, hex and octal digits past 2^64 - 1: ERANGE before get_unit_factor
    for (const digits of [
      "99999999999999999999",
      "0xFFFFFFFFFFFFFFFFF",
      "02000000000000000000000",
    ]) {
      expect(parseGitUlong(digits)).toBe("out of range");
      expect(parseGitUlong(`${digits}k`)).toBe("out of range");
      expect(parseGitUlong(`${digits}x`)).toBe("out of range");
      expect(parseGitUlong(` ${digits}z`)).toBe("out of range");
    }
    // within uintmax_t: the bad suffix decides
    expect(parseGitUlong("10000000000000000000x")).toBe("invalid unit");
    expect(parseGitUlong("0xFFFFFFFFFFFFFFFFz")).toBe("invalid unit");
    expect(parseGitUlong("01777777777777777777777z")).toBe("invalid unit");
    // within uintmax_t, a valid unit taking it past the limit
    expect(parseGitUlong("20000000000000000000")).toBe("out of range");
    expect(parseGitUlong("0xFFFFFFFFFFFFFFFk")).toBe("out of range");
    // strtoumax stops at the first digit its base does not take
    expect(parseGitUlong("089")).toBe("invalid unit");
    expect(parseGitUlong("0x")).toBe("invalid unit");
    expect(parseGitUlong("017")).toBe(15);
  });

  it("parseGitIntWithReason: digits overflowing intmax_t are out of range whatever the suffix", () => {
    for (const digits of [
      "99999999999999999999",
      "9223372036854775808",
      "0x8000000000000000",
      "01000000000000000000000",
    ]) {
      expect(parseGitIntWithReason(digits)).toBe("out of range");
      expect(parseGitIntWithReason(`${digits}k`)).toBe("out of range");
      expect(parseGitIntWithReason(`${digits}x`)).toBe("out of range");
    }
    expect(parseGitIntWithReason("0xFFFFFFFFFFFFFFFFFz")).toBe("out of range");
    expect(parseGitIntWithReason("-99999999999999999999x")).toBe("out of range");
    // -2^63 itself fits intmax_t: the suffix decides
    expect(parseGitIntWithReason("-9223372036854775808x")).toBe("invalid unit");
    expect(parseGitIntWithReason("9223372036854775807x")).toBe("invalid unit");
    expect(parseGitIntWithReason("0x7fffffffffffffffz")).toBe("invalid unit");
    expect(parseGitIntWithReason("0777777777777777777777z")).toBe("invalid unit");
    expect(parseGitIntWithReason("9999999999x")).toBe("invalid unit");
    expect(parseGitIntWithReason("lots")).toBe("invalid unit");
    expect(parseGitIntWithReason("")).toBe("invalid unit");
    // fits intmax_t, valid unit, past the int
    expect(parseGitIntWithReason("9999999999")).toBe("out of range");
    expect(parseGitIntWithReason("0x7fffffffffffffffk")).toBe("out of range");
    expect(parseGitIntWithReason("2g")).toBe("out of range");
    expect(parseGitIntWithReason("-2147483648")).toBe(-2147483648);
    expect(parseGitIntWithReason("-2147483649")).toBe("out of range");
    expect(parseGitIntWithReason("-0")).toBe(0);
    expect(parseGitIntWithReason(" +1k")).toBe(1024);
  });
});

describe("units git does not know, Object.prototype's names included (statewalker/webrun-vcs#661)", () => {
  it("is invalid unit, never a crash", () => {
    for (const unit of [
      "constructor",
      "__proto__",
      "CONSTRUCTOR",
      "toString",
      "hasOwnProperty",
      "\u212a",
    ]) {
      expect(parseGitIntWithReason(`1${unit}`)).toBe("invalid unit");
      expect(parseGitUlong(`0${unit}`)).toBe("invalid unit");
      expect(parseGitInt(`1${unit}`)).toBeUndefined();
      expect(parseGitBool(`1${unit}`)).toBeUndefined();
    }
  });
});
