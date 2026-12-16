import { defineConfig } from "rolldown";

export default defineConfig({
  input: {
    index: "src/index.ts",
    "commands/index": "src/commands/index.ts",
  },
  output: {
    dir: "dist",
    format: "esm",
    entryFileNames: "[name].js",
    chunkFileNames: "[name]-[hash].js",
  },
  external: [
    /^@statewalker\/vcs-commands(\/.*)?$/,
    /^@statewalker\/vcs-core(\/.*)?$/,
    /^@statewalker\/vcs-utils(\/.*)?$/,
  ],
  treeshake: true,
});
