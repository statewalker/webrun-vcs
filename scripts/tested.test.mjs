// node --test scripts/tested.test.mjs: the selection options of scripts/tested.mjs, run against
// this repository (CI's shard jobs depend on them: `status --package=... --json`, `run --exclude`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "tested.mjs");
const COMMANDS = "packages/vcs-commands";

function tested(...args) {
  const run = spawnSync(process.execPath, [script, ...args, "--source=head"], {
    encoding: "utf8",
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}
const json = (...args) => JSON.parse(tested("status", "--json", ...args).stdout);

test("status --package --json reports that package alone", () => {
  const { pending, packages } = json(`--package=${COMMANDS}`);
  assert.equal(packages.length, 1);
  assert.equal(packages[0].dir, COMMANDS);
  assert.equal(packages[0].test, ["changed", "new", "forced"].includes(packages[0].state));
  assert.equal(pending, packages[0].test ? 1 : 0);
});

test("--all forces the package, whatever its records say", () => {
  const { pending, packages } = json(`--package=${COMMANDS}/`, "--all");
  assert.deepEqual(packages, [{ dir: COMMANDS, state: "forced", test: true }]);
  assert.equal(pending, 1);
});

test("--exclude leaves the package out and keeps the others", () => {
  const all = json().packages.map((p) => p.dir);
  const rest = json(`--exclude=${COMMANDS}`).packages.map((p) => p.dir);
  assert.ok(all.includes(COMMANDS));
  assert.deepEqual(
    rest,
    all.filter((d) => d !== COMMANDS),
  );
});

test("--exclude and --package take several values", () => {
  const two = json("--package=packages/vcs-core,packages/vcs-utils").packages.map((p) => p.dir);
  assert.deepEqual(two, ["packages/vcs-core", "packages/vcs-utils"]);
  const one = json(
    "--package=packages/vcs-core",
    "--package=packages/vcs-utils",
    "--exclude=packages/vcs-utils",
  ).packages.map((p) => p.dir);
  assert.deepEqual(one, ["packages/vcs-core"]);
});

test("run --exclude tests nothing it excludes", () => {
  // A benchmark app has no tests: with vcs-commands excluded, nothing is left to run.
  const run = tested(
    "run",
    "--package=apps/benchmarks/delta-compression",
    `--package=${COMMANDS}`,
    `--exclude=${COMMANDS}`,
    "--all",
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`skip  ${COMMANDS} \\(excluded\\)`));
  assert.match(run.stdout, /nothing to test/);
});

test("a directory that is no workspace package is refused", () => {
  const run = tested("status", "--exclude=packages/vcs-comands");
  assert.equal(run.status, 2);
  assert.match(run.stderr, /no workspace package at packages\/vcs-comands/);
});

// --- tiered tests (statewalker/webrun-vcs#879): scripts/affected-tests.mjs

import { classify, createGraph, facadeMethods, parseModule } from "./affected-tests.mjs";

const affected = join(dirname(fileURLToPath(import.meta.url)), "affected-tests.mjs");
function select(...args) {
  const run = spawnSync(process.execPath, [affected, `--package=${COMMANDS}`, "--json", ...args], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

/** A workspace in memory: a package `p` with a barrel, a facade and tests, and a dependency. */
function workspace(extra = {}) {
  const files = {
    "p/src/index.ts": 'export * from "./a/index.js";\nexport * from "./git.js";\n',
    "p/src/a/index.ts": 'export * from "./one.js";\nexport * from "./two.js";\n',
    "p/src/a/one.ts":
      'import { helper } from "dep";\nexport class One { run() { return helper(); } }\n',
    "p/src/a/two.ts": "// a comment: import { nothing } from './nowhere.js'\nexport class Two {}\n",
    "p/src/git.ts": [
      'import { One, Two } from "./a/index.js";',
      "export class Git {",
      "  one(): One {",
      "    return new One();",
      "  }",
      "  two(): Two {",
      "    return new Two();",
      "  }",
      "}",
      "",
    ].join("\n"),
    "p/tests/one.test.ts": 'import { One } from "../src/index.js";\nnew One();\n',
    "p/tests/two.test.ts": 'import { Two } from "../src/index.js";\nnew Two();\n',
    "p/tests/via-git.test.ts": 'import { open } from "./support.ts";\nopen().two();\n',
    "p/tests/support.ts":
      'import { Git } from "../src/index.js";\nexport const open = () => new Git();\n',
    "p/tests/fixtures/data.json": "{}",
    "p/package.json": "{}",
    "dep/src/index.ts": "export function helper() {}\n",
    "dep/package.json": "{}",
    ...extra,
  };
  const graph = createGraph({
    read: (path) => files[path],
    files: Object.keys(files),
    packageDir: "p",
    resolveBare: (s) => (s === "dep" ? "dep/src/index.ts" : undefined),
    facades: ["p/src/git.ts"],
  });
  const tests = Object.keys(files).filter((f) => f.endsWith(".test.ts"));
  const run = (changed, forceAll) =>
    classify({
      changed,
      packageDir: "p",
      reached: ["dep"],
      globalFiles: ["pnpm-lock.yaml"],
      tests,
      reach: graph.reach,
      forceAll,
    });
  return { graph, run };
}

test("affected: imports are followed through barrels to the defining file", () => {
  const { run } = workspace();
  assert.deepEqual(run(["p/src/a/two.ts"]).tests, ["tests/two.test.ts", "tests/via-git.test.ts"]);
  assert.deepEqual(run(["p/src/a/one.ts"]).tests, ["tests/one.test.ts"]);
});

test("affected: a facade is followed by the methods called on it", () => {
  const { run } = workspace();
  // via-git calls .two(): One's file does not reach it, Two's and the facade's do
  assert.ok(!run(["p/src/a/one.ts"]).tests.includes("tests/via-git.test.ts"));
  assert.deepEqual(run(["p/src/git.ts"]).tests, ["tests/via-git.test.ts"]);
  assert.deepEqual(
    [...facadeMethods("class G {\n  a(): X {\n    return y();\n  }\n}\n").keys()],
    ["a"],
  );
});

test("affected: a barrel on the way counts, and dependencies' sources", () => {
  const { run } = workspace();
  assert.equal(run(["p/src/a/index.ts"]).tests.length, 3);
  assert.deepEqual(run(["dep/src/index.ts"]).tests, ["tests/one.test.ts"]);
  assert.deepEqual(run(["p/tests/support.ts"]).tests, ["tests/via-git.test.ts"]);
});

test("affected: configuration, fixtures and global inputs run everything", () => {
  const { run } = workspace();
  for (const changed of [
    "p/package.json",
    "p/tests/fixtures/data.json",
    "p/vitest.config.ts",
    "p/tests/spawn-helper-setup.ts",
    "pnpm-lock.yaml",
    "dep/package.json",
  ]) {
    const r = run([changed]);
    assert.equal(r.mode, "all", changed);
    assert.equal(r.tests.length, 3, changed);
  }
  assert.equal(run([], "the version pull request").mode, "all");
});

test("affected: a change no test reads runs nothing", () => {
  const { run } = workspace();
  assert.deepEqual(run(["README.md", "dep/README.md", "other/src/x.ts"]), {
    mode: "none",
    reason: "no source or test file the tests read changed",
    changed: ["README.md", "dep/README.md", "other/src/x.ts"],
    tests: [],
    native: [],
  });
});

test("affected: comments are no imports; named re-exports and namespaces resolve", () => {
  assert.deepEqual(parseModule("// import { x } from './y.js'\nconst a = 1;\n").imports, []);
  const info = parseModule('export { a as b } from "./c.js";\nimport * as ns from "./d.js";\n');
  assert.deepEqual(info.reexports, [{ from: "./c.js", pairs: [["a", "b"]] }]);
  assert.deepEqual(info.imports, [{ from: "./d.js", names: "*" }]);
});

test("affected: one command file of vcs-commands runs its own tests, not the package", () => {
  const r = select("--changed=packages/vcs-commands/src/commands/request-pull-command.ts");
  assert.equal(r.mode, "related");
  assert.ok(r.tests.includes("tests/request-pull-native.test.ts"));
  assert.ok(r.tests.length < 20, r.tests.join(" "));
});

test("affected: a fixture or the package's config of vcs-commands runs the whole package", () => {
  for (const changed of [
    "packages/vcs-commands/tests/fixtures/t4034-diff-words.json",
    "packages/vcs-commands/vitest.config.ts",
    ".tested/config.json",
  ]) {
    const r = select(`--changed=${changed}`);
    assert.equal(r.mode, "all", changed);
    assert.ok(r.tests.length > 400);
  }
  assert.equal(select("--changed=README.md").mode, "none");
});

test("affected: a facade's private methods, its fields and constructor are followed", () => {
  const methods = facadeMethods(
    [
      'import { Unused } from "./unused.js";',
      "export class G {",
      "  readonly #store = makeStore();",
      "  constructor() {",
      "    init();",
      "  }",
      "  public a(): X {",
      "    this.check();",
      "    return y();",
      "  }",
      "  private check(): void {",
      "    guard();",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  const a = methods.get("a");
  for (const id of ["y", "guard", "makeStore", "init"]) assert.ok(a.has(id), id);
  assert.ok(!a.has("Unused"), "the module's imports are not the class's code");
});

test("affected: destructured exports define their names", () => {
  const info = parseModule("export const [getT, setT] = pair();\nexport const { a, b: c } = o;\n");
  for (const id of ["getT", "setT", "a", "c"]) assert.ok(info.defs.has(id), id);
});

test("affected: a changed source no test reaches runs nothing; an unimported helper, all", () => {
  const { run } = workspace({ "p/src/lonely.ts": "export const lonely = 1;\n" });
  const lonely = run(["p/src/lonely.ts"]);
  assert.equal(lonely.mode, "none");
  assert.deepEqual(lonely.tests, []);
  const helper = run(["p/tests/spawn-helper.mjs"]);
  assert.equal(helper.mode, "all");
  assert.equal(helper.tests.length, 3);
});

test("affected: the build inputs of a reached package and CI's workflow run everything", () => {
  const { run } = workspace();
  for (const changed of ["dep/tsconfig.json", "dep/rolldown.config.js"])
    assert.equal(run([changed]).mode, "all", changed);
  assert.equal(run(["dep/tests/x.test.ts", "dep/docs/a.md"]).mode, "none");
  for (const changed of [".github/workflows/ci.yml", ".gitattributes"])
    assert.equal(select(`--changed=${changed}`).mode, "all", changed);
  assert.ok(
    select("--changed=packages/vcs-store-files/src/refs/retired-ref-store.ts").tests.length > 400,
    "Git.checkClosed() reaches the retired-ref-store check from every facade call",
  );
});
