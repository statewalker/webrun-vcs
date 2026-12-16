import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globals: false,
    environment: "node",
    testTimeout: 180_000,
    // One Enroute node per test file; the files must not race for the cache.
    fileParallelism: false,
  },
});
