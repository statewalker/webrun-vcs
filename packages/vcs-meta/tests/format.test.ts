/**
 * Targets, keys, tree paths, list entry names and set member ids, as git-meta's reference
 * implementation (git-meta-lib types.rs, tree_paths.rs, list_value.rs) computes them; the
 * expected strings are those of its own unit tests.
 */
import { describe, expect, it } from "vitest";

import {
  decodePathTargetSegments,
  formatMetaTarget,
  isMetaListEntryName,
  MetaFormatError,
  metaListDirPath,
  metaListEntryName,
  metaListEntryTombstonePath,
  metaSetMemberId,
  metaSetMemberTombstonePath,
  metaStringPath,
  metaTargetBasePath,
  metaTombstonePath,
  parseMetaPathParts,
  parseMetaTarget,
  sha1HexOf,
  validateMetaKey,
  valueShardPrefix,
} from "../src/index.js";

const SHA = "13a7d29cde8f8557b54fd6474f547a56822180ae";

describe("targets", () => {
  it("parses commit, project, path, branch and change-id targets", () => {
    expect(parseMetaTarget("commit:abc123")).toEqual({ type: "commit", value: "abc123" });
    expect(parseMetaTarget("project")).toEqual({ type: "project", value: "" });
    expect(parseMetaTarget("project:ignored")).toEqual({ type: "project", value: "" });
    expect(parseMetaTarget("path:src/foo.rs")).toEqual({ type: "path", value: "src/foo.rs" });
    expect(parseMetaTarget("branch:sc-branch-1-deadbeef").type).toBe("branch");
    expect(parseMetaTarget("change-id:a:b:c")).toEqual({ type: "change-id", value: "a:b:c" });
  });

  it("refuses short values, unknown types and missing colons", () => {
    expect(() => parseMetaTarget("commit:ab")).toThrow(MetaFormatError);
    expect(() => parseMetaTarget("unknown:abc123")).toThrow(MetaFormatError);
    expect(() => parseMetaTarget("commit")).toThrow(MetaFormatError);
    // three bytes, as Rust's `str::len`, not three characters
    expect(parseMetaTarget("path:é1").value).toBe("é1");
  });

  it("formats targets back", () => {
    expect(formatMetaTarget(parseMetaTarget("path:src/x"))).toBe("path:src/x");
    expect(formatMetaTarget(parseMetaTarget("project"))).toBe("project");
  });

  it("computes base paths with fanout and path escaping", () => {
    expect(metaTargetBasePath(parseMetaTarget(`commit:${SHA}`))).toBe(`commit/13/${SHA}`);
    expect(metaTargetBasePath(parseMetaTarget("project"))).toBe("project");
    const prefix = sha1HexOf("sc-branch-1-deadbeef").slice(0, 2);
    expect(valueShardPrefix("sc-branch-1-deadbeef")).toBe(prefix);
    expect(metaTargetBasePath(parseMetaTarget("branch:sc-branch-1-deadbeef"))).toBe(
      `branch/${prefix}/sc-branch-1-deadbeef`,
    );
    expect(metaTargetBasePath(parseMetaTarget("path:src/main.rs"))).toBe(
      "path/src/main.rs/__target__",
    );
    expect(metaTargetBasePath(parseMetaTarget("path:src/__generated/file.rs"))).toBe(
      "path/src/~__generated/file.rs/__target__",
    );
    expect(metaTargetBasePath(parseMetaTarget("path:src/~scratch/file.rs"))).toBe(
      "path/src/~~scratch/file.rs/__target__",
    );
    expect(decodePathTargetSegments(["src", "~__generated", "file.rs"])).toBe(
      "src/__generated/file.rs",
    );
    expect(decodePathTargetSegments(["~~scratch"])).toBe("~scratch");
  });

  it("uses the SHA-1 of the value for fanout", () => {
    // `printf main | sha1sum`
    expect(sha1HexOf("main")).toBe("b28b7af69320201d1cf206ebf28373980add1451");
    expect(valueShardPrefix("main")).toBe("b2");
  });
});

describe("keys", () => {
  it("rejects reserved and unsafe segments", () => {
    for (const bad of [
      "",
      "agent:__value",
      "__list:chat",
      "__custom:model",
      "agent:/model",
      "agent::model",
      "agent:.",
      "agent:..",
      "a\u0000b",
    ]) {
      expect(() => validateMetaKey(bad), bad).toThrow(MetaFormatError);
    }
    expect(() => validateMetaKey("agent:model:version")).not.toThrow();
  });

  it("builds the value, list, set and tombstone paths", () => {
    const t = parseMetaTarget(`commit:${SHA}`);
    expect(metaStringPath(t, "agent:model")).toBe(`commit/13/${SHA}/agent/model/__value`);
    expect(metaListDirPath(t, "agent:chat")).toBe(`commit/13/${SHA}/agent/chat/__list`);
    expect(metaTombstonePath(t, "agent:chat")).toBe(
      `commit/13/${SHA}/__tombstones/agent/chat/__deleted`,
    );
    expect(metaListEntryTombstonePath(t, "chat", "1-abcde")).toBe(
      `commit/13/${SHA}/chat/__list/__tombstones/1-abcde`,
    );
    expect(metaSetMemberTombstonePath(t, "owners", "ff")).toBe(
      `commit/13/${SHA}/owners/__tombstones/ff`,
    );
  });
});

describe("list entries and set members", () => {
  it("names list entries by time and the value's SHA-1", () => {
    expect(metaListEntryName(1771232450203, "hello")).toBe("1771232450203-aaf4c");
    expect(isMetaListEntryName("1771232450203-23c0f")).toBe(true);
    expect(isMetaListEntryName("123-abc")).toBe(false);
    expect(isMetaListEntryName("-23c0f")).toBe(false);
    expect(isMetaListEntryName("model")).toBe(false);
  });

  it("names set members by their git blob id", () => {
    // `printf hello | git hash-object --stdin`
    expect(metaSetMemberId("hello")).toBe("b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0");
  });
});

describe("tree path parsing", () => {
  it("finds a branch name holding slashes through its fanout", () => {
    const name = "feature/x/y";
    const parts = metaStringPath(parseMetaTarget(`branch:${name}`), "k").split("/");
    expect(parseMetaPathParts(parts)).toEqual({
      targetType: "branch",
      targetValue: name,
      keyParts: ["k", "__value"],
    });
  });

  it("decodes escaped path targets and ignores paths outside the layout", () => {
    const parts = metaStringPath(parseMetaTarget("path:src/__gen/a.rs"), "owner").split("/");
    expect(parseMetaPathParts(parts)?.targetValue).toBe("src/__gen/a.rs");
    expect(parseMetaPathParts(["README.md"])).toBeUndefined();
    expect(parseMetaPathParts(["path", "src", "owner", "__value"])).toBeUndefined();
  });
});
