/**
 * Tests for parsePackedRefs
 *
 * Moved from core/tests/refs/refs.test.ts since parsePackedRefs is now in store-files.
 */

import { createInMemoryFilesApi, createRef, RefStorage } from "@statewalker/vcs-core";
import { readText } from "@statewalker/vcs-utils/files";
import { describe, expect, it } from "vitest";
import { findPackedRef, parsePackedRefs } from "../../src/refs/packed-refs-reader.js";
import { writePackedRefs } from "../../src/refs/packed-refs-writer.js";

describe("parsePackedRefs", () => {
  it("parses empty content", () => {
    const result = parsePackedRefs("");

    expect(result.refs).toEqual([]);
    expect(result.peeled).toBe(false);
  });

  it("parses simple refs", () => {
    const content = `# pack-refs with:
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/heads/feature
`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(2);
    expect(result.refs[0].name).toBe("refs/heads/main");
    expect(result.refs[0].objectId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(result.refs[1].name).toBe("refs/heads/feature");
    expect(result.refs[1].objectId).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  });

  it("parses refs with peeled header", () => {
    const content = `# pack-refs with: peeled
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main
`;

    const result = parsePackedRefs(content);

    expect(result.peeled).toBe(true);
    expect(result.refs[0].peeled).toBe(true);
  });

  it("parses peeled tags", () => {
    const content = `# pack-refs with: peeled
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v1.0
^bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(1);
    const tag = result.refs[0];
    expect(tag.name).toBe("refs/tags/v1.0");
    expect(tag.objectId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(tag.peeledObjectId).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(tag.peeled).toBe(true);
  });

  it("handles mixed refs and tags", () => {
    const content = `# pack-refs with: peeled
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v1.0
^cccccccccccccccccccccccccccccccccccccccc
dddddddddddddddddddddddddddddddddddddddd refs/heads/feature
`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(3);

    // Non-tag ref
    expect(result.refs[0].name).toBe("refs/heads/main");
    expect(result.refs[0].peeledObjectId).toBeUndefined();

    // Peeled tag
    expect(result.refs[1].name).toBe("refs/tags/v1.0");
    expect(result.refs[1].peeledObjectId).toBe("cccccccccccccccccccccccccccccccccccccccc");

    // Another non-tag ref
    expect(result.refs[2].name).toBe("refs/heads/feature");
    expect(result.refs[2].peeledObjectId).toBeUndefined();
  });

  it("handles Windows line endings", () => {
    const content = `# pack-refs with:\r\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main\r\n`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(1);
    expect(result.refs[0].name).toBe("refs/heads/main");
  });

  it("handles old Mac line endings", () => {
    const content = `# pack-refs with:\raaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main\r`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(1);
    expect(result.refs[0].name).toBe("refs/heads/main");
  });

  it("ignores blank lines", () => {
    const content = `# pack-refs with:

aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main

bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/heads/feature

`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(2);
  });

  it("ignores comment lines", () => {
    const content = `# pack-refs with:
# This is a comment
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main
# Another comment
`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(1);
    expect(result.refs[0].name).toBe("refs/heads/main");
  });

  it("normalizes object IDs to lowercase", () => {
    const content = `# pack-refs with:
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA refs/heads/main
`;

    const result = parsePackedRefs(content);

    expect(result.refs[0].objectId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  });

  it("throws on invalid line format", () => {
    const content = `# pack-refs with:
invalidline
`;

    expect(() => parsePackedRefs(content)).toThrow("Invalid packed-refs line");
  });

  it("throws on invalid object ID length", () => {
    const content = `# pack-refs with:
shortid refs/heads/main
`;

    expect(() => parsePackedRefs(content)).toThrow("Invalid object ID");
  });

  it("throws on peeled line before ref", () => {
    const content = `# pack-refs with: peeled
^aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
`;

    expect(() => parsePackedRefs(content)).toThrow("Peeled line before ref");
  });

  it("parses refs without header", () => {
    const content = `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/heads/feature
`;

    const result = parsePackedRefs(content);

    expect(result.refs.length).toBe(2);
    expect(result.peeled).toBe(false);
    // Without peeled header, refs are not marked as peeled
    expect(result.refs[0].peeled).toBe(false);
  });
});

describe("writePackedRefs", () => {
  it("writes refs in git's order (byte order, uppercase first)", async () => {
    const files = createInMemoryFilesApi();
    const id = "a".repeat(40);
    const names = [
      "refs/heads/b",
      "refs/heads/B",
      "refs/heads/a/b",
      "refs/heads/a-b",
      "refs/tags/é",
    ];
    await writePackedRefs(
      files,
      ".git",
      names.map((name) => createRef(name, id, RefStorage.PACKED)),
    );
    const text = await readText(files, ".git/packed-refs");
    const written = text
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.slice(41));
    expect(written).toEqual([
      "refs/heads/B",
      "refs/heads/a-b",
      "refs/heads/a/b",
      "refs/heads/b",
      "refs/tags/é",
    ]);
  });
});

describe("findPackedRef: the file read once for many refs (statewalker/webrun-vcs#1001)", () => {
  const line = (digit: string, name: string) => `${digit.repeat(40)} ${name}\n`;
  const text = `# pack-refs with: peeled fully-peeled sorted \n${line("a", "refs/heads/a")}${line("b", "refs/heads/b")}`;

  /** An in-memory FilesApi with `lstat`, whose clock the test sets, counting packed-refs reads. */
  function filesAt(modified: { at: number }) {
    const files = createInMemoryFilesApi();
    const read = files.read.bind(files);
    const counter = { reads: 0 };
    const wrapped = Object.assign(files, {
      read: ((path, o) => {
        if (path.endsWith("packed-refs")) counter.reads++;
        return read(path, o);
      }) as typeof files.read,
      lstat: async (path: string) => {
        const s = await files.stats(path);
        return s && { kind: s.kind, size: s.size ?? 0, lastModified: modified.at };
      },
    });
    return { files: wrapped, counter };
  }

  it("reads it again only once it changed", async () => {
    const modified = { at: Date.now() - 60_000 };
    const { files, counter } = filesAt(modified);
    await files.write("/.git/packed-refs", [new TextEncoder().encode(text)]);
    expect((await findPackedRef(files, "/.git", "refs/heads/a"))?.objectId).toBe("a".repeat(40));
    expect((await findPackedRef(files, "/.git", "refs/heads/b"))?.objectId).toBe("b".repeat(40));
    expect(await findPackedRef(files, "/.git", "refs/heads/c")).toBeUndefined();
    expect(counter.reads).toBe(1);

    await files.write("/.git/packed-refs", [
      new TextEncoder().encode(text.replace(/a{40}/, "c".repeat(40))),
    ]);
    modified.at += 1000;
    expect((await findPackedRef(files, "/.git", "refs/heads/a"))?.objectId).toBe("c".repeat(40));
    expect(counter.reads).toBe(2);
  });

  it("does not trust a file written a moment ago", async () => {
    const { files, counter } = filesAt({ at: Date.now() });
    await files.write("/.git/packed-refs", [new TextEncoder().encode(text)]);
    await findPackedRef(files, "/.git", "refs/heads/a");
    await files.write("/.git/packed-refs", [
      new TextEncoder().encode(text.replace(/a{40}/, "c".repeat(40))),
    ]);
    expect((await findPackedRef(files, "/.git", "refs/heads/a"))?.objectId).toBe("c".repeat(40));
    expect(counter.reads).toBe(2);
  });
});
