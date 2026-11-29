/**
 * `parsePersonIdent` reads ident lines as git's `split_ident_line` (ident.c) does; the
 * expected values are what `git log --format=%an|%ae|%at` prints for each line
 * (statewalker/webrun-vcs#647, `tests/malformed-idents-native.test.ts` in vcs-commands).
 */
import { describe, expect, it } from "vitest";
import { formatPersonIdent, parsePersonIdent } from "../../../src/index.js";

describe("parsePersonIdent", () => {
  it("reads a well-formed line", () => {
    expect(parsePersonIdent("A U Thor <a@x> 1112911993 -0700")).toEqual({
      name: "A U Thor",
      email: "a@x",
      timestamp: 1112911993,
      tzOffset: "-0700",
    });
  });

  it("takes the date after the line's last '>' and blanks around it", () => {
    expect(parsePersonIdent("A <a@x>> 1112911993 -0700")).toMatchObject({
      email: "a@x",
      timestamp: 1112911993,
    });
    expect(parsePersonIdent("A  <a@x>  1112911993\t+0100")).toEqual({
      name: "A",
      email: "a@x",
      timestamp: 1112911993,
      tzOffset: "+0100",
    });
  });

  it("reads a line without '<...>' as a malformed ident", () => {
    for (const line of ["A U Thor 1112911993 -0700", "", "A <a@x 1 +0000"]) {
      expect(parsePersonIdent(line)).toEqual({
        name: "",
        email: "",
        timestamp: 0,
        tzOffset: "+0000",
        malformed: "ident",
      });
    }
  });

  it("reads a line without a date and zone as a person only", () => {
    for (const line of ["A <a@x>", "A <a@x> 1112911993", "A <a@x> junk +0000", "A <a@x> 1 +"]) {
      expect(parsePersonIdent(line)).toEqual({
        name: "A",
        email: "a@x",
        timestamp: 0,
        tzOffset: "+0000",
        malformed: "date",
      });
    }
  });

  it("refuses to write a malformed ident", () => {
    expect(() => formatPersonIdent(parsePersonIdent("A <a@x>"))).toThrow(/malformed/);
  });
});
