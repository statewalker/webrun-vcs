/**
 * `git column` against native git: the layouts of git's t9002-column.sh (`never`, `plain`,
 * `--nl`, `column`/`row`, `dense`/`nodense`, padding, indent, `$COLUMNS` and `--width`),
 * `column.ui`/`column.<command>` from the command line and `.git/config`, the values and
 * options git refuses, wide and coloured items. Run with the system git (2.43) and with a
 * 2.5x git first on `PATH`.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openOurs } from "./merge-native-helpers.js";
import { nativeGitAvailable } from "./native-git-http-backend.js";
import {
  git,
  native,
  nativeAtLeast,
  nativeCompatibility,
  type Outcome,
  outcomeOf,
} from "./plumbing-native-support.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeGit = nativeGitAvailable() && process.platform === "linux" ? describe : describe.skip;

let root = "";
let repo = "";

const LISTA = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\n";

interface Case {
  args: string[];
  input?: string;
  columns?: string;
  config?: [string, string][];
}

/** Our `git [-c k=v]... column <args>`. */
async function ours({ args, input = LISTA, columns, config = [] }: Case): Promise<Outcome> {
  const env: Record<string, string> = {
    HOME: root,
    ...(columns !== undefined ? { COLUMNS: columns } : {}),
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(
      config.flatMap(([k, v], i) => [
        [`GIT_CONFIG_KEY_${i}`, k],
        [`GIT_CONFIG_VALUE_${i}`, v],
      ]),
    ),
  };
  const { createNodeGitHostEnvironment } = await import("@statewalker/vcs-utils-node/files");
  const g = await openOurs(repo, createNodeGitHostEnvironment({ env }));
  const cmd = g.column().setCompatibility(nativeCompatibility());
  cmd.setInput(Buffer.from(input, "latin1"));
  for (const [i, a] of args.entries()) {
    const [name, value] = a.includes("=")
      ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]
      : [a, undefined];
    if (name === "--command" && i === 0) cmd.setCommand(value as string);
    else if (name === "--mode") cmd.setMode(value ?? true);
    else if (name === "--no-mode") cmd.setMode(false);
    else if (name === "--raw-mode") cmd.setRawMode(Number(value));
    else if (name === "--width") cmd.setWidth(Number(value));
    else if (name === "--padding") cmd.setPadding(Number(value));
    else if (name === "--indent") cmd.setIndent(value as string);
    else if (name === "--nl") cmd.setNl(value as string);
    else throw new Error(`unknown option ${a}`);
  }
  return outcomeOf(await cmd.call());
}

/** Native and ours given one case; native's outcome. */
async function twin(c: Case): Promise<Outcome> {
  const n = native(
    root,
    repo,
    [...(c.config ?? []).flatMap(([k, v]) => ["-c", `${k}=${v}`]), "column", ...c.args],
    { stdin: c.input ?? LISTA, env: c.columns !== undefined ? { COLUMNS: c.columns } : {} },
  );
  expect(await ours(c), JSON.stringify(c)).toEqual(n);
  return n;
}

describeGit("git column against native git", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "column-"));
    repo = join(root, "repo");
    git(root, root, ["init", "-q", repo]);
  });
  afterAll(() => removeTempDir(root), CLEANUP_TIMEOUT);

  it('t9002-column.sh: "never"', async () => {
    expect((await twin({ args: ["--indent=Z", "--mode=never"] })).out).toBe(LISTA);
  });

  it('t9002-column.sh: "always"', async () => {
    expect((await twin({ args: ["--indent=Z", "--mode=plain"] })).out).toContain("Zeleven\n");
  });

  it('t9002-column.sh: "--nl"', async () => {
    expect((await twin({ args: ["--nl=Z\n", "--mode=plain"] })).out).toContain("elevenZ\n");
  });

  it('t9002-column.sh: "80 columns"', async () => {
    const n = await twin({ args: ["--mode=column"], columns: "80" });
    expect(n.out).toBe(
      "one    two    three  four   five   six    seven  eight  nine   ten    eleven\n",
    );
  });

  it('t9002-column.sh: "COLUMNS = 1"', async () => {
    expect((await twin({ args: ["--mode=column"], columns: "1" })).out).toBe(LISTA);
  });

  it('t9002-column.sh: "width = 1"', async () => {
    expect((await twin({ args: ["--mode=column", "--width=1"] })).out).toBe(LISTA);
  });

  it('t9002-column.sh: "20 columns"', async () => {
    expect((await twin({ args: ["--mode=column"], columns: "20" })).out).toBe(
      "one    seven\ntwo    eight\nthree  nine\nfour   ten\nfive   eleven\nsix\n",
    );
  });

  it('t9002-column.sh: "20 columns, nodense"', async () => {
    await twin({ args: ["--mode=column,nodense"], columns: "20" });
  });

  it('t9002-column.sh: "20 columns, dense"', async () => {
    expect((await twin({ args: ["--mode=column,dense"], columns: "20" })).out).toBe(
      "one   five  nine\ntwo   six   ten\nthree seven eleven\nfour  eight\n",
    );
  });

  it('t9002-column.sh: "20 columns, padding 2"', async () => {
    await twin({ args: ["--mode=column", "--padding=2"], columns: "20" });
  });

  it('t9002-column.sh: "20 columns, indented"', async () => {
    await twin({ args: ["--mode=column", "--indent=  "], columns: "20" });
  });

  it('t9002-column.sh: "20 columns, row first"', async () => {
    await twin({ args: ["--mode=row"], columns: "20" });
  });

  it('t9002-column.sh: "20 columns, row first, nodense"', async () => {
    await twin({ args: ["--mode=row,nodense"], columns: "20" });
  });

  it('t9002-column.sh: "20 columns, row first, dense"', async () => {
    expect((await twin({ args: ["--mode=row,dense"], columns: "20" })).out).toBe(
      "one   two    three\nfour  five   six\nseven eight  nine\nten   eleven\n",
    );
  });

  it('t9002-column.sh: "padding must be non-negative"', async () => {
    const n = await twin({
      args: ["--mode=column", "--padding=-1"],
      input: "1 2 3 4 5 6\n",
      columns: "20",
    });
    if (nativeAtLeast(2, 44)) expect(n).toMatchObject({ status: 128 });
  });

  it("modes: auto never lays out, a layout alone is always, the last word wins", async () => {
    for (const mode of [
      "auto",
      "column,auto",
      "row,never",
      "always",
      "dense",
      "row dense",
      "row,nodense,dense",
      "plain,always",
      "never,row",
      ",,row,,",
    ]) {
      await twin({ args: [`--mode=${mode}`], columns: "30" });
    }
    await twin({ args: ["--mode"], columns: "30" });
    await twin({ args: ["--mode=row", "--no-mode"], columns: "30" });
    await twin({ args: ["--raw-mode=17"], columns: "30" });
    await twin({ args: ["--raw-mode=145", "--mode=never"], columns: "30" });
    await twin({ args: ["--mode=column", "--raw-mode=0"], columns: "30" });
  });

  it("refused modes and options", async () => {
    expect((await twin({ args: ["--mode=foo"] })).status).toBe(129);
    await twin({ args: ["--mode=Row"] });
    await twin({ args: ["--mode=nocolumn"] });
    await twin({ args: ["--mode=nodense"], columns: "30" });
  });

  it("column.ui and column.<command> from the command line", async () => {
    await twin({ args: [], columns: "30", config: [["column.ui", "always"]] });
    await twin({ args: [], columns: "30", config: [["column.ui", "row,dense"]] });
    await twin({ args: [], columns: "30", config: [["column.ui", "dense"]] });
    // only --command reads column.<name>
    await twin({ args: [], columns: "30", config: [["column.foo", "row"]] });
    await twin({ args: ["--command=foo"], columns: "30", config: [["column.foo", "row"]] });
    await twin({
      args: ["--command=foo"],
      columns: "30",
      config: [
        ["column.foo", "row"],
        ["column.ui", "column,dense"],
      ],
    });
    await twin({ args: ["--mode=never"], columns: "30", config: [["column.ui", "row"]] });
    await twin({ args: ["--mode=always"], columns: "30", config: [["column.ui", "row,dense"]] });
    expect((await twin({ args: [], config: [["column.ui", "bogus"]] })).status).toBe(128);
    await twin({ args: ["--command=foo"], config: [["column.foo", "row x"]] });
  });

  it("column.ui in .git/config: a bad value and a variable without a value", async () => {
    writeFileSync(
      join(repo, ".git/config"),
      "[core]\n\trepositoryformatversion = 0\n[column]\n\tui = row,bogus\n",
    );
    expect((await twin({ args: [] })).status).toBe(128);
    writeFileSync(
      join(repo, ".git/config"),
      "[core]\n\trepositoryformatversion = 0\n[column]\n\tui\n",
    );
    expect((await twin({ args: [] })).status).toBe(128);
    writeFileSync(
      join(repo, ".git/config"),
      "[core]\n\trepositoryformatversion = 0\n[column]\n\tui = row\n",
    );
    await twin({ args: [], columns: "30" });
    writeFileSync(join(repo, ".git/config"), "[core]\n\trepositoryformatversion = 0\n");
  });

  it("widths: wide characters, colour sequences, CR LF lines, a missing last newline", async () => {
    const input = Buffer.from("中文\n\x1b[31mred\x1b[m\nplain\ncr\r\ncafé\nlast", "utf8").toString(
      "latin1",
    );
    for (const mode of ["column", "row", "column,dense", "row,dense"]) {
      await twin({ args: [`--mode=${mode}`], input, columns: "24" });
    }
    // bytes that are no UTF-8 count one column each
    await twin({ args: ["--mode=column"], input: "caf\xe9\nab\nabcd\nx\n", columns: "14" });
    await twin({ args: ["--mode=column"], input: "", columns: "14" });
    for (const mode of ["column", "row", "column,dense", "row,dense"]) {
      await twin({ args: [`--mode=${mode}`, "--width=-5"], columns: "14" });
      await twin({ args: [`--mode=${mode}`, "--width=3", "--indent=abcdef"], columns: "14" });
    }
    await twin({ args: ["--mode=row", "--indent=\t", "--nl=|\n", "--padding=0"], columns: "20" });
  });
});
