/**
 * `localTimeIsDst` against glibc's `localtime_r`: the `tm_isdst` values below are what glibc
 * (2.39, Ubuntu's tzdata) gives for each instant, so the test needs no native code, only the
 * timezone data every runtime has (statewalker/webrun-vcs#528).
 */
import { afterEach, describe, expect, it } from "vitest";

import { localTimeIsDst } from "../../src/date/index.js";

const at = (iso: string) => Date.parse(iso) / 1000;

describe("localTimeIsDst: localtime_r's tm_isdst", () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  const cases: [zone: string, instant: string, isdst: 0 | 1][] = [
    // a one-way change of the standard offset (-04:30 to -04:00 on 2016-05-01) is no summer time
    ["America/Caracas", "2016-01-15T12:00:00Z", 0],
    ["America/Caracas", "2016-04-30T12:00:00Z", 0],
    ["America/Caracas", "2016-05-01T12:00:00Z", 0],
    ["America/Caracas", "2016-07-15T12:00:00Z", 0],
    ["America/Caracas", "2016-12-15T12:00:00Z", 0],
    ["America/Caracas", "2007-07-15T12:00:00Z", 0],
    ["America/Caracas", "2008-01-15T12:00:00Z", 0],
    // ordinary summer time
    ["Europe/Berlin", "2016-01-15T12:00:00Z", 0],
    ["Europe/Berlin", "2016-07-15T12:00:00Z", 1],
    ["Europe/Berlin", "2026-03-29T00:59:59Z", 0],
    ["Europe/Berlin", "2026-03-29T01:00:00Z", 1],
    ["Europe/Berlin", "2026-10-25T00:59:59Z", 1],
    ["Europe/Berlin", "2026-10-25T01:00:00Z", 0],
    ["America/New_York", "2016-01-15T12:00:00Z", 0],
    ["America/New_York", "2016-07-15T12:00:00Z", 1],
    ["America/New_York", "2026-12-15T12:00:00Z", 0],
    ["America/New_York", "2026-06-15T12:00:00Z", 1],
    // southern hemisphere: summer across the new year
    ["Australia/Sydney", "2016-01-15T12:00:00Z", 1],
    ["Australia/Sydney", "2016-07-15T12:00:00Z", 0],
    // a summer offset held through a whole winter (Chile, 2015) is still summer time
    ["America/Santiago", "2016-03-01T12:00:00Z", 1],
    ["America/Santiago", "2016-07-15T12:00:00Z", 0],
    // no summer time at all
    ["UTC", "2016-07-15T12:00:00Z", 0],
    ["Asia/Kolkata", "2016-07-15T12:00:00Z", 0],
    // the last summer before a zone kept its summer offset for good is still summer time
    ["Europe/Istanbul", "2016-07-15T12:00:00Z", 1],
    ["Europe/Istanbul", "2020-07-15T12:00:00Z", 0],
    ["America/Whitehorse", "2020-07-15T12:00:00Z", 1],
    ["America/Whitehorse", "2024-06-15T12:00:00Z", 0],
    // Moscow after 2014's return to +03
    ["Europe/Moscow", "2016-07-15T12:00:00Z", 0],
  ];

  for (const [zone, instant, isdst] of cases) {
    it(`${zone} at ${instant} is ${isdst}`, () => {
      process.env.TZ = zone;
      expect(localTimeIsDst(at(instant))).toBe(isdst);
    });
  }
});
