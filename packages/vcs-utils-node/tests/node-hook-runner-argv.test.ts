/**
 * `createNodeHookRunner().run` of an argv invocation (`argv: true`): git's run-command.c with
 * `use_shell = 0` (`pipe_command` of `gpg.ssh.defaultKeyCommand`): the program is exec'd as
 * `execvp` runs it, its arguments passed verbatim (no shell, no `~` or variable expansion), a
 * bare word looked up in `PATH`, and a program that cannot start reported as `startFailure`.
 */
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeHookRunner } from "../src/files/index.js";
import { CLEANUP_TIMEOUT, removeTempDir } from "./temp-dir-support.js";

const describeUnix = process.platform === "win32" ? describe.skip : describe;
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describeUnix("createNodeHookRunner().run with argv", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "hook-argv-"));
  });
  afterEach(() => removeTempDir(dir), CLEANUP_TIMEOUT);

  /** An executable printing each argument on a line of its own. */
  async function program(path: string): Promise<string> {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, '#!/bin/sh\nfor a in "$@"; do printf "[%s]\\n" "$a"; done\n');
    await chmod(path, 0o755);
    return path;
  }

  const invocation = (path: string, args: string[]) => ({
    name: "gpg.ssh.defaultKeyCommand",
    path,
    args,
    env: { HOME: dir, PATH: join(dir, "bin") },
    cwd: "",
    hostCwd: dir,
    stdoutToStderr: false,
    argv: true,
  });

  it("passes shell metacharacters through verbatim and runs a path holding a space", async () => {
    const path = await program(join(dir, "ssh tools", "agent-key"));
    const runner = createNodeHookRunner({ env: {} });
    const args = ["$HOME", "~/x", "a b", "'q'", "; echo injected", "*"];
    const outcome = await runner.run(invocation(path, args));
    expect(outcome?.exitCode).toBe(0);
    expect(outcome?.startFailure).toBeUndefined();
    expect(decode(outcome?.stdout ?? new Uint8Array())).toBe(
      `${args.map((a) => `[${a}]`).join("\n")}\n`,
    );
  });

  it("looks a bare word up in PATH and runs a relative path from the cwd", async () => {
    await program(join(dir, "bin", "keycmd"));
    const runner = createNodeHookRunner({ env: {} });
    const bare = await runner.run(invocation("keycmd", ["x"]));
    expect(bare?.exitCode).toBe(0);
    expect(decode(bare?.stdout ?? new Uint8Array())).toBe("[x]\n");
    const relative = await runner.run(invocation("bin/keycmd", ["y"]));
    expect(decode(relative?.stdout ?? new Uint8Array())).toBe("[y]\n");
  });

  it("expands no ~ and reports a program it cannot start", async () => {
    await program(join(dir, "bin", "keycmd"));
    const runner = createNodeHookRunner({ env: {} });
    const tilde = await runner.run(invocation("~/bin/keycmd", []));
    expect(tilde?.startFailure).toBe("No such file or directory");
    expect(tilde?.exitCode).toBe(127);
    expect(tilde?.stderr.length).toBe(0);
    const missing = await runner.run(invocation("nosuchkeycmd", []));
    expect(missing?.startFailure).toBe("No such file or directory");
    await writeFile(join(dir, "plain"), "data");
    const notExecutable = await runner.run(invocation(join(dir, "plain"), []));
    expect(notExecutable?.startFailure).toBe("Permission denied");
  });
});
