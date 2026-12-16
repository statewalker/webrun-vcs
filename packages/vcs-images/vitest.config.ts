import path from "node:path";
import { defineConfig } from "vitest/config";

const src = (pkg: string, sub = "index.ts") =>
  path.resolve(import.meta.dirname, `../${pkg}/src/${sub}`);

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globals: false,
    environment: "node",
    testTimeout: 30000,
  },
  resolve: {
    alias: [
      // workspace packages resolve to their sources; the `-node` regexes precede the plain ones
      {
        find: /^@statewalker\/vcs-utils-node\/(.*)$/,
        replacement: path.resolve(import.meta.dirname, "../vcs-utils-node/src/$1/index.ts"),
      },
      { find: /^@statewalker\/vcs-utils-node$/, replacement: src("vcs-utils-node") },
      {
        find: /^@statewalker\/vcs-utils\/(.*)$/,
        replacement: path.resolve(import.meta.dirname, "../vcs-utils/src/$1/index.ts"),
      },
      { find: /^@statewalker\/vcs-utils$/, replacement: src("vcs-utils") },
      { find: /^@statewalker\/vcs-core$/, replacement: src("vcs-core") },
      {
        find: /^@statewalker\/vcs-working-tree\/transformation$/,
        replacement: src("vcs-working-tree", "transformation/index.ts"),
      },
      { find: /^@statewalker\/vcs-working-tree$/, replacement: src("vcs-working-tree") },
      { find: /^@statewalker\/vcs-store-files$/, replacement: src("vcs-store-files") },
      { find: /^@statewalker\/vcs-store-kv$/, replacement: src("vcs-store-kv") },
      {
        find: /^@statewalker\/vcs-store-sql\/adapters\/sql-js$/,
        replacement: src("vcs-store-sql", "adapters/sql-js-adapter.ts"),
      },
      { find: /^@statewalker\/vcs-store-sql$/, replacement: src("vcs-store-sql") },
      { find: /^@statewalker\/vcs-images$/, replacement: src("vcs-images") },
    ],
  },
});
