/**
 * Type tests for `createHistory`: each backend type takes its own config
 * (statewalker/webrun-vcs#813). Checked by `tsc -p tsconfig.test.json`
 * (`pnpm typecheck:tests`); the `@ts-expect-error` lines fail it when the
 * call they mark compiles.
 */

import {
  createHistory,
  type GitFilesBackendConfig,
  type HistoryBackendConfigs,
  type MemoryBackendConfig,
} from "@statewalker/vcs-core";
import { describe, expectTypeOf, it } from "vitest";
import type { DatabaseClient } from "../src/database-client.js";
import type { SQLStorageBackendConfig } from "../src/index.js";

describe("createHistory typing", () => {
  it("maps each backend type to its config", () => {
    expectTypeOf<HistoryBackendConfigs["sql"]>().toEqualTypeOf<SQLStorageBackendConfig>();
    expectTypeOf<HistoryBackendConfigs["git-files"]>().toEqualTypeOf<GitFilesBackendConfig>();
    expectTypeOf<HistoryBackendConfigs["memory"]>().toEqualTypeOf<MemoryBackendConfig>();
  });

  it("accepts each backend's own config", () => {
    // Never called: only the types are checked.
    const calls = (db: DatabaseClient) => [
      createHistory("sql", { db }),
      createHistory("git-files", { path: ".git" }),
      createHistory("memory", {}),
    ];
    expectTypeOf(calls).toBeFunction();
  });

  it("refuses another backend's config and unknown keys", () => {
    const calls = (db: DatabaseClient) => [
      // @ts-expect-error: the SQL backend takes `db`, not `path`
      createHistory("sql", { path: "x" }),
      // @ts-expect-error: an unknown key on a known backend
      createHistory("sql", { db, connectionString: "x" }),
      // @ts-expect-error: an unknown key on a known backend
      createHistory("git-files", { path: ".git", db }),
      // @ts-expect-error: an unknown backend type
      createHistory("nope", {}),
    ];
    expectTypeOf(calls).toBeFunction();
  });
});
