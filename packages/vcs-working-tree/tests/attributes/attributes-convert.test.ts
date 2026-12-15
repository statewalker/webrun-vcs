/**
 * git's attributes (`attr.c`) and content conversion (`convert.c`), portable parts: the
 * values here are what native git gives for the same input (checked with `git check-attr`,
 * `git hash-object --path` and `git ls-files --eol` when written); the native-git twins in
 * `@statewalker/vcs-commands` compare them end to end.
 */
import type { Blobs, Trees } from "@statewalker/vcs-core";
import { describe, expect, it } from "vitest";
import {
  AttributesResolver,
  attributePatternMatches,
  parseAttributePattern,
  parseAttributes,
} from "../../src/attributes/index.js";
import {
  countIdent,
  crlfToGit,
  crlfToWorktree,
  DEFAULT_EOL_SETTINGS,
  eolStatsAscii,
  type FilterDriver,
  FilterDriverError,
  FilterDriverRunError,
  GitContentFilter,
  identToGit,
  identToWorktree,
  isBinaryContent,
  reencode,
  SafeCrlfError,
  validateEncoding,
} from "../../src/convert/index.js";
import { attributesIndexOf, createMemoryWorktree } from "../../src/worktree/index.js";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function resolver(files: Record<string, string>, extra: { info?: string; global?: string } = {}) {
  return new AttributesResolver({
    inTree: async (dir) => files[dir],
    ...(extra.info !== undefined ? { info: async () => extra.info } : {}),
    ...(extra.global !== undefined ? { global: async () => extra.global } : {}),
  });
}

describe("attributes: parsing", () => {
  it("reads states, quoted patterns, macros, and drops what git drops (with its warnings)", () => {
    const warnings: string[] = [];
    const rules = parseAttributes(
      [
        "# comment",
        "*.txt text -diff !merge eol=crlf",
        '"a b.txt" binary',
        "[attr]mine text eol=lf",
        "!neg text",
        "x -bad=1 9ok",
        "y in valid!",
      ].join("\n"),
      { source: ".gitattributes", macrosAllowed: false, onWarning: (m) => warnings.push(m) },
    );
    expect(rules).toHaveLength(3);
    expect(rules[0]).toMatchObject({
      kind: "pattern",
      states: [
        { name: "text", setting: true },
        { name: "diff", setting: false },
        { name: "merge", setting: null },
        { name: "eol", setting: "crlf" },
      ],
    });
    expect(rules[1]).toMatchObject({ kind: "pattern", pattern: { pattern: "a b.txt" } });
    expect(warnings).toEqual([
      "[attr]mine text eol=lf not allowed: .gitattributes:4",
      "Negative patterns are ignored in git attributes\nUse '\\!' for literal leading exclamation.",
      "valid! is not a valid attribute name: .gitattributes:7",
    ]);
  });

  it("matches patterns as git's path_matches: basename, anchored, relative to the file's directory", () => {
    const m = (p: string, path: string, base = "") =>
      attributePatternMatches(parseAttributePattern(p), path, base);
    expect(m("*.txt", "a/b/c.txt")).toBe(true);
    expect(m("/c.txt", "a/c.txt")).toBe(false);
    expect(m("c.txt", "a/c.txt", "a")).toBe(true);
    expect(m("b/*.txt", "a/b/c.txt", "a")).toBe(true);
    expect(m("b/*.txt", "a/b/c.txt")).toBe(false);
    expect(m("a/**", "a/b/c.txt")).toBe(true);
    expect(m("dir/", "dir")).toBe(false);
    expect(
      attributePatternMatches(parseAttributePattern("*.TXT"), "x.txt", "", { ignoreCase: true }),
    ).toBe(true);
  });
});

describe("attributes: resolution", () => {
  it("deeper files and info/attributes win; later lines and states win; macros expand when set", async () => {
    const r = resolver(
      {
        "": "[attr]mine text eol=crlf\n*.txt text eol=lf\n*.txt eol=crlf\n*.bin binary\n",
        sub: "*.txt -text mine\n*.dat mine\n*.raw -mine\n",
      },
      { info: "info.txt !text\n" },
    );
    expect(Object.fromEntries(await r.get("a.txt"))).toEqual({ text: true, eol: "crlf" });
    // the macro set later on the same line wins over -text
    expect(Object.fromEntries(await r.get("sub/a.txt"))).toEqual({
      text: true,
      eol: "crlf",
      mine: true,
    });
    expect(Object.fromEntries(await r.get("sub/x.raw"))).toEqual({ mine: false });
    expect(Object.fromEntries(await r.get("x.bin"))).toEqual({
      binary: true,
      diff: false,
      merge: false,
      text: false,
    });
    expect((await r.get("info.txt", ["text", "eol"])).get("text")).toBeUndefined();
    expect((await r.get("info.txt", ["text", "eol"])).get("eol")).toBe("crlf");
  });
});

describe("line endings", () => {
  const settings = DEFAULT_EOL_SETTINGS;
  it("classifies content as git's ls-files --eol does", () => {
    expect(eolStatsAscii(enc("a\nb\n"))).toBe("lf");
    expect(eolStatsAscii(enc("a\r\nb\r\n"))).toBe("crlf");
    expect(eolStatsAscii(enc("a\r\nb\n"))).toBe("mixed");
    expect(eolStatsAscii(enc("a\rb\n"))).toBe("-text");
    expect(eolStatsAscii(enc("a\0b"))).toBe("-text");
    expect(eolStatsAscii(enc("abc"))).toBe("none");
    expect(eolStatsAscii(new Uint8Array())).toBe("none");
    expect(isBinaryContent(enc(`${"x".repeat(128)}\x01`))).toBe(false);
    expect(isBinaryContent(enc(`${"x".repeat(128)}\x01\x02`))).toBe(true);
  });

  it("cleans and smudges as convert.c (auto skips binary and lone CR; text keeps lone CR)", async () => {
    expect(dec(await crlfToGit("a", enc("a\r\nb\r\n"), "text-input", settings))).toBe("a\nb\n");
    expect(dec(await crlfToGit("a", enc("a\r\rb\r\n"), "text-input", settings))).toBe("a\r\rb\n");
    expect(dec(await crlfToGit("a", enc("a\rb\r\n"), "auto", settings))).toBe("a\rb\r\n");
    expect(
      dec(
        await crlfToGit("a", enc("a\r\n"), "auto", settings, { hasCrlfInIndex: async () => true }),
      ),
    ).toBe("a\r\n");
    expect(dec(crlfToWorktree(enc("a\nb\r\nc\n"), "text-crlf", settings))).toBe("a\r\nb\r\nc\r\n");
    // auto does not touch a file with CRLF in it
    expect(dec(crlfToWorktree(enc("a\nb\r\n"), "auto-crlf", settings))).toBe("a\nb\r\n");
  });

  it("core.safecrlf: warns or refuses as git", async () => {
    const warnings: string[] = [];
    await crlfToGit("x.txt", enc("a\nb\n"), "text-crlf", settings, {
      roundTrip: "warn",
      onWarning: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([
      "in the working copy of 'x.txt', LF will be replaced by CRLF the next time Git touches it",
    ]);
    await expect(
      crlfToGit("x.txt", enc("a\r\nb\n"), "text-input", settings, { roundTrip: "die" }),
    ).rejects.toThrow(new SafeCrlfError("CRLF would be replaced by LF in x.txt"));
  });
});

describe("ident and working-tree-encoding", () => {
  it("expands and collapses $Id$ as git", () => {
    const id = "d670460b4b4aece5915caf5c68d12f560a9fe3e4";
    const src = enc("$Id$ $Id: x $ $Id: a b $ $Id\n");
    expect(countIdent(src)).toBe(3);
    expect(dec(identToWorktree(src, id))).toBe(`$Id: ${id} $ $Id: ${id} $ $Id: a b $ $Id\n`);
    expect(dec(identToGit(enc(`$Id: ${id} $ $Id: a b $`)))).toBe("$Id$ $Id$");
  });

  it("re-encodes UTF-16 with git's BOM rules", () => {
    const utf8 = enc("hé\n");
    const u16 = reencode(utf8, "UTF-16", "UTF-8");
    expect(Array.from(u16 ?? [])).toEqual([0xff, 0xfe, 0x68, 0, 0xe9, 0, 0x0a, 0]);
    expect(dec(reencode(u16 ?? new Uint8Array(), "UTF-8", "UTF-16") ?? new Uint8Array())).toBe(
      "hé\n",
    );
    expect(Array.from(reencode(utf8, "UTF-16BE", "UTF-8") ?? [])).toEqual([
      0, 0x68, 0, 0xe9, 0, 0x0a,
    ]);
    expect(validateEncoding("a", "UTF-16", new Uint8Array([0x68, 0]))?.error).toBe(
      "BOM is required in 'a' if encoded as UTF-16",
    );
    expect(validateEncoding("a", "utf-16le", new Uint8Array([0xff, 0xfe]))?.error).toBe(
      "BOM is prohibited in 'a' if encoded as utf-16le",
    );
    expect(reencode(utf8, "SHIFT-JIS", "UTF-8")).toBeUndefined();
  });
});

describe("GitContentFilter on a memory worktree", () => {
  const stores = { blobs: {} as Blobs, trees: {} as Trees };
  it("hashes and writes through the filter (core.autocrlf=true) and leaves links alone", async () => {
    const worktree = createMemoryWorktree(stores);
    const config = { "core.autocrlf": "true" } as Record<string, unknown>;
    worktree.setContentFilter?.(new GitContentFilter({ worktree, config }));
    await worktree.writeContent("a.txt", enc("one\ntwo\n"));
    let content: Uint8Array = new Uint8Array();
    for await (const chunk of worktree.readContent("a.txt")) content = chunk;
    expect(dec(content)).toBe("one\r\ntwo\r\n");
    // the blob of "one\ntwo\n"
    expect(await worktree.computeHash("a.txt")).toBe("814f4a422927b82f5f8a43f8fab6d3839e3983f2");
    await worktree.writeContent("raw.txt", enc("x\n"), { raw: true });
    for await (const chunk of worktree.readContent("raw.txt")) content = chunk;
    expect(dec(content)).toBe("x\n");
    await worktree.writeContent("link", enc("target\n"), { mode: 0o120000 });
    for await (const chunk of worktree.readContent("link")) content = chunk;
    expect(dec(content)).toBe("target\n");
  });
});

describe("GitContentFilter: where a smudge reads attributes", () => {
  const stores = { blobs: {} as Blobs, trees: {} as Trees };
  const blobsOf = (contents: Record<string, string>) =>
    ({
      load: async (id: string) => (contents[id] !== undefined ? [enc(contents[id])] : undefined),
    }) as unknown as Blobs;
  const read = async (worktree: ReturnType<typeof createMemoryWorktree>, path: string) => {
    let content: Uint8Array = new Uint8Array();
    for await (const chunk of worktree.readContent(path)) content = chunk;
    return dec(content);
  };

  it("a checkout context reads the index it names first; the default reads the worktree first", async () => {
    const worktree = createMemoryWorktree(stores);
    const filter = new GitContentFilter({
      worktree,
      blobs: blobsOf({ crlf: "*.txt eol=crlf\n" }),
    });
    worktree.setContentFilter?.(filter);
    await worktree.writeContent(".gitattributes", enc("*.txt -text\n"));
    const index = attributesIndexOf([[".gitattributes", "crlf"]]);
    await worktree.writeContent("a.txt", enc("x\n"), {
      attributes: { direction: "checkout", index },
    });
    expect(await read(worktree, "a.txt")).toBe("x\r\n");
    // the worktree's file first (git's checkout -- <path>)
    await worktree.writeContent("b.txt", enc("x\n"), {
      attributes: { direction: "checkin", index },
    });
    expect(await read(worktree, "b.txt")).toBe("x\n");
    await worktree.writeContent("c.txt", enc("x\n"));
    expect(await read(worktree, "c.txt")).toBe("x\n");
    // an index without the file: the worktree's
    await worktree.writeContent("d.txt", enc("x\n"), {
      attributes: { direction: "checkout", index: attributesIndexOf([]) },
    });
    expect(await read(worktree, "d.txt")).toBe("x\n");
  });

  it("within a batch, a .gitattributes the worktree rewrites or removes is read again", async () => {
    const worktree = createMemoryWorktree(stores);
    worktree.setContentFilter?.(new GitContentFilter({ worktree }));
    const batch = worktree.batch?.bind(worktree);
    expect(batch).toBeDefined();
    await batch?.(async () => {
      await worktree.writeContent(".gitattributes", enc("*.txt -text\n"));
      await worktree.writeContent("a.txt", enc("x\n"));
      expect(await read(worktree, "a.txt")).toBe("x\n");
      await worktree.writeContent(".gitattributes", enc("*.txt eol=crlf\n"));
      await worktree.writeContent("b.txt", enc("x\n"));
      expect(await read(worktree, "b.txt")).toBe("x\r\n");
      await worktree.remove(".gitattributes");
      await worktree.writeContent("c.txt", enc("x\n"));
      expect(await read(worktree, "c.txt")).toBe("x\n");
    });
  });
});

describe("attributes: a leading BOM", () => {
  const matchesC = (rules: ReturnType<typeof parseAttributes>) => {
    const rule = rules[0];
    if (rule?.kind !== "pattern") throw new Error("expected a pattern rule");
    return attributePatternMatches(rule.pattern, "c.txt", "");
  };

  it("skips one BOM, as git does: a second one stays in the pattern", () => {
    const bom = [0xef, 0xbb, 0xbf];
    const line = [...new TextEncoder().encode("c.txt foo\n")];
    expect(matchesC(parseAttributes(new Uint8Array([...bom, ...line])))).toBe(true);
    expect(matchesC(parseAttributes(new Uint8Array([...bom, ...bom, ...line])))).toBe(false);
    // text handed in loses its one BOM too
    expect(matchesC(parseAttributes("\ufeffc.txt foo\n"))).toBe(true);
  });
});

describe("attribute patterns: byte-exact literal parts, ASCII-only case folding", () => {
  const cafe = "caf\u00e9";
  const match = (p: string, path: string, base = "", ignoreCase = false) =>
    attributePatternMatches(parseAttributePattern(p), path, base, { ignoreCase });

  it("compares a literal prefix or suffix holding half of a UTF-8 sequence as bytes", () => {
    expect(match("caf\udcc3*", cafe)).toBe(true);
    expect(match("/caf\udcc3*", cafe)).toBe(true);
    expect(match("d/caf\udcc3*", `d/${cafe}`)).toBe(true);
    expect(match("caf\udcc3*", `sub/${cafe}`, "sub")).toBe(true);
    expect(match("/caf\udcc3*", `sub/${cafe}`, "sub")).toBe(true);
    expect(match("*\udca9", cafe)).toBe(true);
    expect(match("*\udca9", "cafe")).toBe(false);
    expect(match("caf\udcc3\udca9", cafe)).toBe(true);
    expect(match("d/caf\udcc3\udca9", `d/${cafe}`)).toBe(true);
    expect(match("caf\udce9", cafe)).toBe(false);
  });

  it("folds ASCII letters only with ignoreCase (fspathncmp, WM_CASEFOLD)", () => {
    expect(match("README", "readme", "", true)).toBe(true);
    expect(match("D/*.TXT", "d/x.txt", "", true)).toBe(true);
    expect(match("x.txt", "SUB/x.txt", "sub", true)).toBe(true);
    expect(match("\u00c9t\u00e9", "\u00e9t\u00e9", "", true)).toBe(false);
    expect(match("*\u00c9", "x\u00e9", "", true)).toBe(false);
    expect(match("d/\u00c9", "d/\u00e9", "", true)).toBe(false);
    expect(match("\u212a", "k", "", true)).toBe(false);
  });
});

describe("attributes: a path ending in a slash", () => {
  // JGit AttributesMatcherTest#testTrailingSlash / #testFileNameWildcards, values from
  // `git check-attr`: attr.c's collect_some_attrs reads `src/new/` as the directory
  // `src/new` (path_matches' isdir), in the files of `src`
  it("is a directory, matched without its slash", async () => {
    const r = resolver({ "": "/src/ne? test\nsrc/ dir\n", "src/new": "* inner\n" });
    expect((await r.get("src/new/", ["test", "inner"])).get("test")).toBe(true);
    expect((await r.get("src/new/", ["inner"])).get("inner")).toBe(undefined);
    expect((await r.get("src/", ["dir"])).get("dir")).toBe(true);
    expect((await r.get("src", ["dir"])).get("dir")).toBe(undefined);
    expect((await r.get("foo/src/", ["dir"])).get("dir")).toBe(true);
  });
});

describe("GitContentFilter: a streamed smudge (FilterDriver.smudgeStream)", () => {
  const stores = { blobs: {} as Blobs, trees: {} as Trees };
  const collect = async (out: Uint8Array | { stream: AsyncIterable<Uint8Array> }) => {
    if (out instanceof Uint8Array) return dec(out);
    let text = "";
    for await (const chunk of out.stream) text += dec(chunk);
    return text;
  };
  async function conversion(
    driver: FilterDriver,
    config: Record<string, unknown> = {},
    warnings: string[] = [],
  ) {
    const worktree = createMemoryWorktree(stores);
    const filter = new GitContentFilter({
      worktree,
      config,
      drivers: { up: driver },
      onWarning: (m) => warnings.push(m),
    });
    await worktree.writeContent(".gitattributes", enc("*.txt filter=up\n"), { raw: true });
    return filter.checkout("a.txt");
  }
  const upper = async function* (content: Uint8Array) {
    for (const ch of dec(content)) yield enc(ch.toUpperCase());
  };

  it("hands the driver's stream on, after ident and eol, with its size", async () => {
    const seen: string[] = [];
    const conv = await conversion(
      {
        smudge: async () => enc("whole"),
        smudgeStream: async (content, context) => {
          seen.push(`${context.path} ${JSON.stringify(dec(content))}`);
          return { size: content.length, stream: upper(content) };
        },
      },
      { "core.autocrlf": "true" },
    );
    const out = await conv?.applyStream?.(enc("ab\n"));
    expect(out).not.toBeInstanceOf(Uint8Array);
    expect((out as { size?: number }).size).toBe(4);
    expect(await collect(out as Uint8Array)).toBe("AB\r\n");
    expect(seen).toEqual(['a.txt "ab\\r\\n"']);
    // apply still runs the whole-buffer smudge
    expect(dec((await conv?.apply(enc("ab\n"))) as Uint8Array)).toBe("whole");
  });

  it("a driver declining (undefined) is smudged whole; one without smudgeStream has no applyStream", async () => {
    const declining = await conversion({
      smudge: async (content) => enc(dec(content).toUpperCase()),
      smudgeStream: async () => undefined,
    });
    expect(dec((await declining?.applyStream?.(enc("ab"))) as Uint8Array)).toBe("AB");
    const plain = await conversion({ smudge: async (content) => content });
    expect(plain?.applyStream).toBeUndefined();
    // an empty smudge command turns the direction off
    const off = await conversion(
      { smudgeStream: async (c) => ({ stream: upper(c) }) },
      { "filter.up.smudge": "" },
    );
    expect(dec((await off?.applyStream?.(enc("ab"))) as Uint8Array)).toBe("ab");
  });

  it("a throw before the stream: the content unfiltered, or a required driver's death", async () => {
    const warnings: string[] = [];
    const failing: FilterDriver = {
      smudgeStream: async () => {
        throw new FilterDriverRunError(["external filter 'up' failed 3"]);
      },
    };
    const conv = await conversion(failing, { "filter.up.smudge": "up" }, warnings);
    expect(dec((await conv?.applyStream?.(enc("ab"))) as Uint8Array)).toBe("ab");
    expect(warnings).toEqual([
      "error: external filter 'up' failed 3",
      "error: external filter 'up' failed",
    ]);
    const required = await conversion({ ...failing, required: true });
    await expect(required?.applyStream?.(enc("ab"))).rejects.toThrow(
      new FilterDriverError("a.txt: smudge filter up failed"),
    );
  });

  it("a throw while the stream is read is the driver's failure", async () => {
    const conv = await conversion({
      smudgeStream: async () => ({
        stream: (async function* () {
          yield enc("A");
          throw new Error("gone");
        })(),
      }),
    });
    const out = await conv?.applyStream?.(enc("ab"));
    await expect(collect(out as Uint8Array)).rejects.toThrow("a.txt: smudge filter up failed");
  });
});
