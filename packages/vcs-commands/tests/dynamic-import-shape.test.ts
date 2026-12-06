// The built chunks' lazy imports must survive a consumer's Vite 5 or 6 build.
//
// Rolldown emits a dynamic import of a module that shares a chunk with others as
// `import("./chunk.js").then((n) => n.<namespace>)`. Vite 5 and 6 (Rollup builds) tree-shake
// `const { a } = await import("x")` by wrapping the `import("x")` alone in a function that
// returns `{ a }`, so a `.then(...)` after it reads a property of that object and gets undefined:
// every push of a page bundled by Vite 6 logged `after-push task failed TypeError: Cannot
// destructure property 'MaintenanceRunCommand' ... as it is undefined` (statewalker/webrun-vcs#863).
// Vite 7 and 8 are not affected.
//
// So source code uses the module object (`const m = await import("x"); m.a(...)`) and never
// destructures an awaited `import()`: Rolldown folds `const m = ...; const { a } = m;` back into
// the destructuring form. This test builds the package as `pnpm build` does (its
// rolldown.config.js, in memory) and scans every chunk with Vite 6's own pattern.
import { type OutputOptions, type RolldownOptions, rolldown } from "rolldown";
import { describe, expect, it } from "vitest";

/** The package's own build configuration, as `pnpm build` (`rolldown -c`) reads it. */
async function buildConfig(): Promise<RolldownOptions & { output: OutputOptions }> {
  const url = new URL("../rolldown.config.js", import.meta.url).href;
  return (await import(url)).default;
}

/** Vite 6.4's `dynamicImportTreeshakenRE` (plugins/importAnalysisBuild.ts), first alternative. */
const VITE_DESTRUCTURED_IMPORT =
  /(?:\bconst\s+|\blet\s+|\bvar\s+|,\s*)\{[^{}.=]+\}\s*=\s*await\s+import\([^)]+\)/g;

/** The destructured awaited imports followed by more code on the import (`.then(...)`). */
export function viteBrokenImports(code: string): string[] {
  const found: string[] = [];
  for (const match of code.matchAll(VITE_DESTRUCTURED_IMPORT)) {
    const end = match.index + match[0].length;
    const rest = code.slice(end, end + 40);
    if (/^\s*(\??\.|\[)/.test(rest)) found.push(`${match[0]}${rest.split("\n")[0]}`);
  }
  return found;
}

describe("lazy imports in the built chunks", () => {
  it("recognises the shape Vite 6 breaks, and only it", () => {
    const broken = 'const { a } = await import("./c.js").then((n) => n.r);';
    expect(viteBrokenImports(broken)).toHaveLength(1);
    for (const fine of [
      'const { a } = await import("./own-chunk.js");',
      'const m = await import("./c.js").then((n) => n.r);',
      'new (await (import("./c.js").then((n) => n.r))).A();',
      'return (await import("./c.js").then((n) => n.t)).f();',
    ]) {
      expect(viteBrokenImports(fine)).toEqual([]);
    }
  });

  it("never destructure an awaited import that Rolldown chains", async () => {
    const config = await buildConfig();
    const bundle = await rolldown({
      ...config,
      cwd: new URL("..", import.meta.url).pathname,
      logLevel: "silent",
    });
    const { output } = await bundle.generate(config.output);
    await bundle.close();
    const broken = output.flatMap((chunk) =>
      chunk.type === "chunk"
        ? viteBrokenImports(chunk.code).map((line) => `${chunk.fileName}: ${line}`)
        : [],
    );
    expect(output.length).toBeGreaterThan(4);
    expect(broken).toEqual([]);
  });
});
