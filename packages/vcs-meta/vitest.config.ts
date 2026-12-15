import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 20000,
  },
  resolve: {
    alias: [
      {
        find: /^@statewalker\/vcs-utils-node\/(.*)$/,
        replacement: path.resolve(import.meta.dirname, "../vcs-utils-node/src/$1/index.ts"),
      },
      {
        find: /^@statewalker\/vcs-utils-node$/,
        replacement: path.resolve(import.meta.dirname, "../vcs-utils-node/src/index.ts"),
      },
      {
        find: /^@statewalker\/vcs-utils\/(.*)$/,
        replacement: path.resolve(import.meta.dirname, "../vcs-utils/src/$1/index.ts"),
      },
      {
        find: /^@statewalker\/vcs-utils$/,
        replacement: path.resolve(import.meta.dirname, "../vcs-utils/src/index.ts"),
      },
      {
        find: "@statewalker/vcs-commands",
        replacement: path.resolve(import.meta.dirname, "../vcs-commands/src/index.ts"),
      },
      {
        find: "@statewalker/vcs-store-files",
        replacement: path.resolve(import.meta.dirname, "../vcs-store-files/src/index.ts"),
      },
      {
        find: "@statewalker/vcs-core",
        replacement: path.resolve(import.meta.dirname, "../vcs-core/src/index.ts"),
      },
    ],
  },
});
