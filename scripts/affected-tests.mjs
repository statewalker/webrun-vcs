#!/usr/bin/env node
// Tiered tests (statewalker/webrun-vcs#879): which test files of a package a change reaches.
//
// `vitest related` follows the import graph file by file, and through this repository's barrels
// (`export * from`, imported as `../src/index.js`, as the conventions require) every source file
// reaches every test that imports the package: 389 of vcs-commands' 502 test files did. So the
// graph here is followed symbol by symbol: an imported name is resolved through the barrels to
// the file that defines it, and that file's own imports are followed the same way. The `Git`
// facade (`facades` below), which imports every command, is followed by the methods called on
// it: a test that calls `.status(` reaches what `status()` uses.
//
//   node scripts/affected-tests.mjs --package=<dir> --base=<commit> [--json] [--force-all=<why>]
//   node scripts/affected-tests.mjs --package=<dir> --changed=<file>,<file>   (try a change)
//   node scripts/affected-tests.mjs --summary=<selection.json>     the selection as Markdown
//
// prints, for the changed files between <commit> and HEAD (`git diff --name-only`):
//   { mode: "all" | "related" | "none", reason, changed, tests: [...], native: [...] }
//   - "all": an input of every test changed: the package's configuration (anything of it that is
//     no TypeScript module: package.json, vitest/tsconfig, fixtures, helper scripts, setup files),
//     a global input (`.tested/config.json`'s globalFiles, itself, the lockfile, pnpm settings,
//     the root package.json, this script, CI's workflow, .gitattributes), a build input of a
//     workspace package it reaches (manifest, tsconfig, bundler config), a module under tests/
//     that no test imports (a spawned helper), or
//     --force-all (CI: the version pull request, scheduled and manual runs, a git version no full
//     run has passed with);
//   - "related": the test files reaching a changed source file (`tests`; `native` the native-git
//     twins among them: `*-native.test.ts`, `*.git.test.ts`), relative to the package;
//   - "none": nothing changed that a test of the package reads, or no test reaches the change.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

const TEST_FILE = /\.test\.[cm]?[jt]s$/;
const NATIVE_TEST = /(-native\.test|\.git\.test|-git3-native\.test)\.[cm]?[jt]s$/;
const MODULE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
// Facades: classes importing every command, followed by the methods a test calls on them.
const FACADES = { "packages/vcs-commands": ["packages/vcs-commands/src/git.ts"] };

/** Source text without comments (strings kept), so the statement patterns see only code. */
export function stripComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i++;
      while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1;
      i++;
      out += text.slice(start, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const names = (list) =>
  list
    .split(",")
    .map((s) => s.trim().replace(/^type\s+/, ""))
    .filter(Boolean)
    .map((s) => {
      const m = /^(\S+)(?:\s+as\s+(\S+))?$/.exec(s);
      return m ? [m[1], m[2] ?? m[1]] : [s, s];
    });

/** The import and export statements of one module. */
export function parseModule(text) {
  const code = stripComments(text);
  const info = {
    defs: new Set(),
    reexports: [], // { from, pairs: [[imported, exported]] }
    stars: [], // { from, as }
    imports: [], // { from, names: [imported] | "*" }
    bindings: new Map(), // local name -> { from, imported }
    localExports: [], // [local, exported]
  };
  const spec = `["']([^"'\\n]+)["']`;
  for (const m of code.matchAll(
    new RegExp(`\\bimport\\s+(?:type\\s+)?([\\w$*{}\\s,]+?)\\s+from\\s*${spec}`, "g"),
  )) {
    const clause = m[1];
    const from = m[2];
    const imported = [];
    let star = false;
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces)
      for (const [name, local] of names(braces[1])) {
        imported.push(name);
        info.bindings.set(local, { from, imported: name });
      }
    const rest = clause.replace(/\{[^}]*\}/, "");
    const ns = /\*\s+as\s+([\w$]+)/.exec(rest);
    if (ns) {
      star = true;
      info.bindings.set(ns[1], { from, imported: "*" });
    }
    const def = /^\s*([\w$]+)\s*(,|$)/.exec(rest);
    if (def && def[1] !== "type") {
      imported.push("default");
      info.bindings.set(def[1], { from, imported: "default" });
    }
    info.imports.push({ from, names: star ? "*" : imported });
  }
  for (const m of code.matchAll(new RegExp(`\\bimport\\s*${spec}`, "g")))
    info.imports.push({ from: m[1], names: "*" });
  for (const m of code.matchAll(new RegExp(`\\bimport\\s*\\(\\s*${spec}\\s*\\)`, "g")))
    info.imports.push({ from: m[1], names: "*" });
  for (const m of code.matchAll(
    new RegExp(`\\bexport\\s+(?:type\\s+)?\\*(?:\\s+as\\s+([\\w$]+))?\\s+from\\s*${spec}`, "g"),
  )) {
    info.stars.push({ from: m[2], as: m[1] });
    if (m[1]) info.defs.add(m[1]);
  }
  for (const m of code.matchAll(
    new RegExp(`\\bexport\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*${spec}`, "g"),
  ))
    info.reexports.push({ from: m[2], pairs: names(m[1]) });
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/g))
    info.localExports.push(...names(m[1]));
  for (const m of code.matchAll(
    /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|function\*?|const|let|var|interface|type|enum|namespace)\s+([\w$]+)/g,
  ))
    info.defs.add(m[1]);
  for (const m of code.matchAll(/\bexport\s+(?:const|let|var)\s+([{[][^=]*?[}\]])\s*=/g))
    for (const id of m[1].match(/[A-Za-z_$][\w$]*/g) ?? []) info.defs.add(id);
  if (/\bexport\s+default\b/.test(code)) info.defs.add("default");
  return info;
}

/**
 * Methods of a facade class: name -> the identifiers its body uses, with those of the methods it
 * calls (`this.check()`, private ones too) and of the code outside any method (fields, the
 * constructor), which every method may run.
 */
export function facadeMethods(text) {
  const own = new Map();
  const shared = new Set();
  const lines = stripComments(text).split("\n");
  let current = null;
  let inClass = false;
  for (const line of lines) {
    if (/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\b/.test(line)) {
      inClass = true;
      continue;
    }
    if (/^\}/.test(line)) inClass = false;
    if (!inClass) continue;
    const head =
      /^ {2}(?:(?:public|private|protected|static|async|get|set|override|readonly)\s+)*(#?[\w$]+)\s*(?:<[^(]*>)?\(/.exec(
        line,
      );
    if (head && !/^ {2}(if|for|while|switch|return)\b/.test(line)) {
      current = head[1] === "constructor" ? null : head[1];
      if (current && !own.has(current)) own.set(current, new Set());
    }
    const ids = line.match(/#?[A-Za-z_$][\w$]*/g) ?? [];
    for (const id of ids) (current ? own.get(current) : shared).add(id.replace(/^#/, ""));
    if (current) for (const id of ids) if (id.startsWith("#")) own.get(current).add(id);
    if (/^ {2}\}/.test(line)) current = null;
  }
  const methods = new Map();
  for (const name of own.keys()) {
    const out = new Set(shared);
    const queue = [name];
    const visited = new Set();
    while (queue.length) {
      const m = queue.pop();
      if (visited.has(m)) continue;
      visited.add(m);
      for (const id of own.get(m) ?? []) {
        out.add(id);
        for (const callee of [id, `#${id}`])
          if (own.has(callee) && !visited.has(callee)) queue.push(callee);
      }
    }
    methods.set(name.replace(/^#/, ""), out);
  }
  return methods;
}

/**
 * The selection over a set of files.
 * @param {object} o
 * @param {(path: string) => string | undefined} o.read  workspace-relative path -> text
 * @param {string[]} o.files       every file of the workspace (relative paths)
 * @param {string} o.packageDir    the package whose tests are selected
 * @param {(specifier: string) => string | undefined} o.resolveBare  a package specifier -> file
 * @param {string[]} [o.facades]   facade files, followed by the methods called on them
 */
export function createGraph({ read, files, packageDir, resolveBare, facades = [] }) {
  const fileSet = new Set(files);
  const modules = new Map();
  const moduleOf = (path) => {
    if (!modules.has(path)) modules.set(path, parseModule(read(path) ?? ""));
    return modules.get(path);
  };
  const resolve = (from, specifier) => {
    if (!specifier.startsWith(".")) return resolveBare(specifier);
    const base = posix.normalize(posix.join(posix.dirname(from), specifier));
    const stem = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
    const candidates = [
      base,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.js`,
      `${stem}.mjs`,
      `${base}/index.ts`,
      `${base}/index.js`,
    ];
    return candidates.find((c) => fileSet.has(c));
  };

  /** A module with everything it re-exports, file by file. */
  const wholeMemo = new Map();
  const whole = (path) => {
    if (!path) return new Set();
    if (!wholeMemo.has(path)) wholeMemo.set(path, wholeOf(path));
    return wholeMemo.get(path);
  };
  const wholeOf = (path, seen = new Set()) => {
    if (!path || seen.has(path)) return seen;
    seen.add(path);
    const info = moduleOf(path);
    for (const s of info.stars) wholeOf(resolve(path, s.from), seen);
    for (const r of info.reexports) wholeOf(resolve(path, r.from), seen);
    return seen;
  };

  /** The files defining `name` as `path` exports it. */
  const definingMemo = new Map();
  const defining = (path, name) => {
    if (!path) return new Set();
    const key = `${path}\0${name}`;
    if (!definingMemo.has(key)) definingMemo.set(key, definingOf(path, name, new Set()));
    return definingMemo.get(key);
  };
  const definingOf = (path, name, seen) => {
    const out = new Set();
    if (!path) return out;
    const key = `${path}\0${name}`;
    if (seen.has(key)) return out;
    seen.add(key);
    const info = moduleOf(path);
    if (name === "*") return whole(path);
    for (const [local, exported] of info.localExports) {
      if (exported !== name) continue;
      const binding = info.bindings.get(local);
      if (binding)
        for (const f of definingOf(resolve(path, binding.from), binding.imported, seen)) out.add(f);
      else out.add(path);
    }
    if (info.defs.has(name)) {
      const star = info.stars.find((s) => s.as === name);
      if (star) for (const f of whole(resolve(path, star.from))) out.add(f);
      else out.add(path);
    }
    for (const r of info.reexports)
      for (const [imported, exported] of r.pairs)
        if (exported === name)
          for (const f of definingOf(resolve(path, r.from), imported, seen)) out.add(f);
    if (out.size === 0)
      for (const s of info.stars)
        if (!s.as) for (const f of definingOf(resolve(path, s.from), name, seen)) out.add(f);
    // a module forwarding the name is read on the way: a change to it counts too
    if (out.size > 0) out.add(path);
    return out;
  };

  const facadeSet = new Set(facades);
  const facadeInfo = new Map();
  const methodsOf = (facade) => {
    if (!facadeInfo.has(facade)) facadeInfo.set(facade, facadeMethods(read(facade) ?? ""));
    return facadeInfo.get(facade);
  };
  /** What a facade method reaches: the files defining the names its body uses. */
  const viaMemo = new Map();
  const viaMethod = (facade, method) => {
    const key = `${facade}\0${method}`;
    if (!viaMemo.has(key)) viaMemo.set(key, viaMethodOf(facade, method));
    return viaMemo.get(key);
  };
  const viaMethodOf = (facade, method) => {
    const out = new Set();
    const info = moduleOf(facade);
    for (const id of methodsOf(facade).get(method) ?? []) {
      const binding = info.bindings.get(id);
      if (binding)
        for (const f of defining(resolve(facade, binding.from), binding.imported)) out.add(f);
    }
    return out;
  };

  /** The files a module reaches, the facades by the methods called in `callers`. */
  const depsMemo = new Map();
  const deps = (path) => {
    if (!depsMemo.has(path)) depsMemo.set(path, depsOf(path));
    return depsMemo.get(path);
  };
  const depsOf = (path) => {
    const out = new Set();
    const info = moduleOf(path);
    for (const imp of info.imports) {
      const target = resolve(path, imp.from);
      if (!target) continue;
      if (imp.names === "*") for (const f of whole(target)) out.add(f);
      else for (const name of imp.names) for (const f of defining(target, name)) out.add(f);
    }
    return out;
  };

  const testsDir = `${packageDir}/`;
  /** The names a file calls as methods (`.name(`). */
  const calledMemo = new Map();
  const calledMethods = (path) => {
    if (!calledMemo.has(path)) {
      const found = new Set();
      for (const m of stripComments(read(path) ?? "").matchAll(
        /\.\s*([\w$]+)\s*(?:<[^>()]*>)?\s*\(/g,
      ))
        found.add(m[1]);
      calledMemo.set(path, found);
    }
    return calledMemo.get(path);
  };
  const memo = new Map();
  const parentsOf = new Map();
  /** How a test reaches a file: the chain of files (and facade methods) from the test. */
  const explain = (test, target) => {
    reach(test);
    const parents = parentsOf.get(test);
    const chain = [target];
    for (let at = target; parents.has(at) && chain.length < 50; ) {
      at = parents.get(at).split(" ")[0];
      chain.push(parents.get(chain.at(-1)) ?? at);
    }
    return chain.reverse();
  };
  /** Every file a test file reaches. */
  const reach = (test) => {
    if (memo.has(test)) return memo.get(test);
    const seen = new Set([test]);
    const parents = new Map();
    parentsOf.set(test, parents);
    const stack = [test];
    // the files whose method calls reach a facade: the package's own test files, and source
    // files importing a facade
    const callers = [];
    for (;;) {
      while (stack.length) {
        const path = stack.pop();
        if (facadeSet.has(path)) continue;
        if (path.startsWith(testsDir)) callers.push(path);
        for (const d of deps(path)) {
          if (facadeSet.has(d) && !path.startsWith(testsDir)) callers.push(path);
          if (!seen.has(d)) {
            seen.add(d);
            parents.set(d, path);
            stack.push(d);
          }
        }
      }
      const reachedFacades = facades.filter((f) => seen.has(f));
      if (reachedFacades.length === 0 || callers.length === 0) break;
      for (const caller of callers.splice(0))
        for (const method of calledMethods(caller))
          for (const facade of reachedFacades) {
            if (!methodsOf(facade).has(method)) continue;
            for (const f of viaMethod(facade, method))
              if (!seen.has(f)) {
                seen.add(f);
                parents.set(f, `${caller} .${method}()`);
                stack.push(f);
              }
          }
      if (stack.length === 0) break;
    }
    memo.set(test, seen);
    return seen;
  };

  return { reach, explain, resolve, defining, whole, moduleOf };
}

/** Bare specifiers of workspace packages: their `exports`' `source`, else `src/<sub>/index.ts`. */
export function workspaceResolver(packages, fileSet) {
  return (specifier) => {
    for (const { dir, name, exports } of packages) {
      if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
      const sub = specifier === name ? "." : `./${specifier.slice(name.length + 1)}`;
      const entry = exports?.[sub];
      const source = typeof entry === "object" && entry ? entry.source : undefined;
      const candidates = [
        source && posix.join(dir, source),
        posix.join(dir, "src", sub === "." ? "index.ts" : `${sub.slice(2)}/index.ts`),
        sub !== "." && posix.join(dir, "src", `${sub.slice(2)}.ts`),
      ].filter(Boolean);
      return candidates.find((c) => fileSet.has(c));
    }
    return undefined;
  };
}

/**
 * The tier of a change for a package.
 * @param {object} o
 * @param {string[]} o.changed     changed files (workspace-relative)
 * @param {string} o.packageDir
 * @param {string[]} o.reached     workspace packages the package's tests reach (dirs)
 * @param {string[]} o.globalFiles inputs of every test
 * @param {string[]} o.tests       the package's test files
 * @param {(test: string) => Set<string>} o.reach
 * @param {string} [o.forceAll]    a reason to run everything
 */
export function classify({ changed, packageDir, reached, globalFiles, tests, reach, forceAll }) {
  const result = (mode, reason, selected = []) => ({
    mode,
    reason,
    changed,
    tests: selected.map((t) => t.slice(packageDir.length + 1)).sort(),
    native: selected
      .filter((t) => NATIVE_TEST.test(t))
      .map((t) => t.slice(packageDir.length + 1))
      .sort(),
  });
  const everything = (reason) => result("all", reason, tests);
  if (forceAll) return everything(forceAll);
  const within = (path, dir) => path.startsWith(`${dir}/`);
  const sources = [];
  for (const path of changed) {
    if (globalFiles.includes(path)) return everything(`${path} is an input of every test`);
    if (within(path, packageDir)) {
      const rel = path.slice(packageDir.length + 1);
      const isModule = MODULE.test(rel) && !/(^|\/)[^/]*\.config\.[cm]?[jt]s$/.test(rel);
      const isSetup = /(^|\/)[^/]*setup[^/]*\.[cm]?[jt]s$/.test(rel) && !TEST_FILE.test(rel);
      if (!isModule || isSetup || !/^(src|tests)\//.test(rel))
        return everything(`${path} is configuration or a fixture of the package`);
      sources.push(path);
      continue;
    }
    const dep = reached.find((d) => within(path, d));
    if (!dep) continue;
    const rel = path.slice(dep.length + 1);
    if (rel.startsWith("src/") && MODULE.test(rel)) sources.push(path);
    // its build input (manifest, tsconfig, bundler config, a non-module under src/): the tests
    // may read its dist/; its own tests and docs are no input of ours
    else if ((rel.startsWith("src/") || !rel.includes("/")) && !/\.md$/i.test(rel))
      return everything(`${path} builds a package the tests reach`);
  }
  if (sources.length === 0) return result("none", "no source or test file the tests read changed");
  const hit = new Set(sources);
  const reachedBy = new Set();
  const selected = tests.filter((t) => {
    let found = false;
    for (const f of reach(t))
      if (hit.has(f)) {
        reachedBy.add(f);
        found = true;
      }
    return found;
  });
  // a module under tests/ that no test imports is run some other way (a spawned helper)
  const helper = sources.find(
    (s) => within(s, `${packageDir}/tests`) && !TEST_FILE.test(s) && !reachedBy.has(s),
  );
  if (helper) return everything(`${helper} is a test helper no test imports (spawned or loaded)`);
  if (selected.length === 0)
    return result("none", `no test file reaches the ${sources.length} changed source file(s)`);
  return result("related", `${sources.length} changed source file(s)`, selected);
}

/** The selection as Markdown, for a job summary. */
export function summary(result) {
  const lines = [`### vcs-commands tests: ${result.mode}`, "", result.reason, ""];
  if (result.mode === "related") {
    lines.push(
      `${result.tests.length} test file(s), ${result.native.length} of them native-git twins, reach the ${result.changed.length} changed file(s):`,
      "",
      ...result.tests.map((t) => `- \`${t}\`${result.native.includes(t) ? " (native)" : ""}`),
    );
  } else if (result.mode === "all") lines.push(`All ${result.tests.length} test files.`);
  else lines.push("No test file runs.");
  return `${lines.join("\n")}\n`;
}

// --- command line

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (option("summary")) {
    process.stdout.write(summary(JSON.parse(readFileSync(option("summary"), "utf8"))));
    process.exit(0);
  }
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const git = (a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  const packageDir = (option("package") ?? "").replace(/\/+$/, "");
  const base = option("base");
  if (!packageDir || !existsSync(join(root, packageDir, "package.json"))) {
    console.error(`no package at --package=${packageDir}`);
    process.exit(2);
  }
  const files = git(["ls-files", "--cached", "--others", "--exclude-standard"])
    .split("\n")
    .filter(Boolean);
  const fileSet = new Set(files);
  const read = (path) => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  };
  const config = JSON.parse(read(".tested/config.json") ?? "{}");
  const packages = files
    .filter((f) => /^(packages|apps\/[^/]+)\/[^/]+\/package\.json$/.test(f))
    .map((f) => {
      const manifest = JSON.parse(read(f) ?? "{}");
      return { dir: posix.dirname(f), name: manifest.name, exports: manifest.exports };
    })
    .filter((p) => p.name);
  const graph = createGraph({
    read,
    files,
    packageDir,
    resolveBare: workspaceResolver(packages, fileSet),
    facades: FACADES[packageDir] ?? [],
  });
  const tests = files.filter((f) => f.startsWith(`${packageDir}/tests/`) && TEST_FILE.test(f));
  // the workspace packages the tests reach: every package a test file reaches a file of
  const reachedDirs = new Set();
  const forceAll = option("force-all");
  let changed = option("changed")?.split(",").filter(Boolean) ?? [];
  if (!forceAll && !option("changed")) {
    if (!base) {
      console.error("--base=<commit> is required (or --force-all=<reason>)");
      process.exit(2);
    }
    try {
      git(["cat-file", "-e", `${base}^{commit}`]);
    } catch {
      git(["fetch", "-q", "--depth=1", "origin", base]);
    }
    changed = git(["diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean);
  }
  for (const p of packages)
    if (p.dir !== packageDir && changed.some((c) => c.startsWith(`${p.dir}/`)))
      if (tests.some((t) => [...graph.reach(t)].some((f) => f.startsWith(`${p.dir}/`))))
        reachedDirs.add(p.dir);
  const globalFiles = [
    ".tested/config.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "scripts/affected-tests.mjs",
    "scripts/tested.mjs",
    ".github/workflows/ci.yml",
    ".gitattributes",
    ...(config.globalFiles ?? []),
  ];
  const result = classify({
    changed,
    packageDir,
    reached: [...reachedDirs],
    globalFiles,
    tests,
    reach: graph.reach,
    forceAll,
  });
  if (args.includes("--json")) console.log(JSON.stringify(result));
  else {
    console.log(`${result.mode}: ${result.reason}`);
    for (const t of result.tests) console.log(`  ${t}`);
  }
}
