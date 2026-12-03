/**
 * GitButler's conflicted-commit format: the message tests of
 * `crates/but-core/src/commit/conflict.rs` (GitButler 989c470) ported, and the
 * `.conflict-files` TOML both ways.
 */

import { describe, expect, it } from "vitest";

import {
  addConflictMarkers,
  CONFLICT_TRAILER,
  encodeConflictEntries,
  messageIsConflicted,
  parseConflictEntries,
  stripConflictMarkers,
} from "../src/index.js";

const marked = addConflictMarkers;
const stripped = stripConflictMarkers;

describe("conflicted commit messages (GitButler conflict.rs tests)", () => {
  it("simple_subject_roundtrip", () => {
    expect(stripped(marked("fix the bug"))).toBe("fix the bug");
    expect(messageIsConflicted(marked("fix the bug"))).toBe(true);
  });

  it("trailing_newline_is_trimmed_by_add", () => {
    expect(stripped(marked("fix the bug\n"))).toBe("fix the bug");
  });

  it("subject_and_body_roundtrip", () => {
    const original = "fix the bug\n\nDetailed explanation here.";
    expect(stripped(marked(original))).toBe(original);
  });

  it("existing_trailers_are_preserved_and_ours_comes_last", () => {
    const original = "fix the bug\n\nChange-Id: I1234567\nSigned-off-by: User <u@e.com>";
    const result = marked(original);
    expect(messageIsConflicted(result)).toBe(true);
    expect(result).toContain("Change-Id: I1234567\n");
    expect(result).toContain("Signed-off-by: User <u@e.com>\n");
    expect(result.indexOf("GitButler-Conflict")).toBeGreaterThan(result.indexOf("Signed-off-by:"));
    // the trailer joins the existing trailer block (no blank line before it)
    expect(result).toContain("Signed-off-by: User <u@e.com>\nGitButler-Conflict:");
    expect(stripped(result)).toBe(original);
  });

  it("subject_with_only_trailers_roundtrip and body_and_trailers_roundtrip", () => {
    for (const original of [
      "fix the bug\n\nChange-Id: I1234567",
      "fix the bug\n\nSome explanation.\n\nChange-Id: I1234567\nSigned-off-by: A <a@b.com>",
    ]) {
      expect(stripped(marked(original))).toBe(original);
    }
  });

  it("writes the exact layout: prefix, blank line, trailer, newline", () => {
    expect(marked("subject\n")).toBe(`[conflict] subject\n\n${CONFLICT_TRAILER}\n`);
  });

  it("prefix_without_trailer_is_not_conflicted, trailer_without_prefix_is_still_conflicted", () => {
    expect(messageIsConflicted("[conflict] looks real but no trailer")).toBe(false);
    const msg = "normal commit\n\nGitButler-Conflict: sneaky";
    expect(messageIsConflicted(msg)).toBe(true);
    expect(stripped(msg)).toBe("normal commit");
  });

  it("add_is_idempotent, add_does_not_double_prefix, strip_is_idempotent", () => {
    const once = marked("subject");
    expect(marked(once)).toBe(once);
    const partial = marked("[conflict] subject");
    expect(partial.split("[conflict] ").length - 1).toBe(1);
    expect(stripped(partial)).toBe("subject");
    expect(stripped(stripped(once))).toBe(stripped(once));
  });

  it("trailing_blank_lines_after_trailer_still_detected", () => {
    expect(messageIsConflicted(`subject\n\n${CONFLICT_TRAILER}\n\n`)).toBe(true);
  });

  it("strip_only_removes_trailer_from_last_paragraph", () => {
    const msg = `[conflict] subject\n\nGitButler-Conflict: mentioned in body\n\n${CONFLICT_TRAILER}\n`;
    expect(messageIsConflicted(msg)).toBe(true);
    const result = stripped(msg);
    expect(result).toContain("GitButler-Conflict: mentioned in body");
    expect(result).not.toContain("This is a GitButler-managed");
  });

  it("strip_removes_our_trailer_even_with_arbitrary_suffix_after_it", () => {
    const suffixed = `${marked("subject\n\nbody")}\n\nthis suffix is arbitrary prose, not a trailer`;
    expect(stripped(suffixed)).toBe(
      "subject\n\nbody\n\nthis suffix is arbitrary prose, not a trailer",
    );
  });

  it("strip_preserves_following_official_trailer_in_same_trailer_block", () => {
    const suffixed = `${marked("subject\n\nbody")}Signed-off-by: A U Thor <author@example.com>\n`;
    expect(stripped(suffixed)).toBe(
      "subject\n\nbody\n\nSigned-off-by: A U Thor <author@example.com>",
    );
  });

  it("mutating_functions_preserve_windows_line_endings", () => {
    const original =
      "fix the bug\r\n\r\nDetailed explanation here.\r\n\r\nChange-Id: I1234567\r\nSigned-off-by: A <a@b.com>";
    const m = marked(original);
    expect(/(^|[^\r])\n/.test(m)).toBe(false);
    expect(messageIsConflicted(m)).toBe(true);
    expect(stripped(m)).toBe(original);
  });

  it("mutating_functions_preserve_mixed_line_endings", () => {
    const original =
      "fix the bug\r\n\r\nDetailed explanation here.\n\nChange-Id: I1234567\r\nSigned-off-by: A <a@b.com>";
    const m = marked(original);
    expect(m.slice("[conflict] ".length).startsWith(original)).toBe(true);
    expect(messageIsConflicted(m)).toBe(true);
    expect(stripped(m)).toBe(original);
  });
});

describe(".conflict-files (ConflictEntries as TOML)", () => {
  it("writes toml::to_string's layout and reads it back", () => {
    const entries = {
      ancestorEntries: ["a.txt"],
      ourEntries: ["a.txt", "dir/b c.txt"],
      theirEntries: [],
    };
    const text = encodeConflictEntries(entries);
    expect(text).toBe(
      'ancestorEntries = ["a.txt"]\nourEntries = ["a.txt", "dir/b c.txt"]\ntheirEntries = []\n',
    );
    expect(parseConflictEntries(text)).toEqual(entries);
  });

  it("quotes paths holding quotes or backslashes as TOML literal strings, escapes others", () => {
    const entries = { ancestorEntries: ['q"x', "b\\s"], ourEntries: ["it's\""], theirEntries: [] };
    const text = encodeConflictEntries(entries);
    expect(text).toContain(`['q"x', 'b\\s']`);
    expect(text).toContain(`["it's\\""]`);
    expect(parseConflictEntries(text)).toEqual(entries);
  });

  it("reads arrays over several lines, comments and missing keys", () => {
    const text = "# meta\nourEntries = [\n  \"a\",\n  'b', # two\n]\n";
    expect(parseConflictEntries(text)).toEqual({
      ancestorEntries: [],
      ourEntries: ["a", "b"],
      theirEntries: [],
    });
    expect(() => parseConflictEntries("ourEntries = 3")).toThrow(/malformed/);
  });
});
