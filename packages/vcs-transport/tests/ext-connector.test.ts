/**
 * The `ext::` connector without native git: remote-ext's command-line expansion, and a
 * session over a `MessagePort` the host's exec hands back (a `MessageChannel` here), with
 * `%G`'s request written first. The native twins are vcs-commands'
 * `ext-transport-native.test.ts`.
 */

import { serveDuplexOverPort } from "@statewalker/webrun-rpc";
import { describe, expect, it } from "vitest";

import {
  createDefaultTransports,
  type ExtCommand,
  parseExtCommand,
  parseGitUrl,
} from "../src/index.js";

describe("parseExtCommand (remote-ext's strip_escapes)", () => {
  it("splits at unescaped spaces and expands %S, %s, % and %%", () => {
    expect(parseExtCommand("sh -c %S% .", "git-upload-pack")).toEqual({
      argv: ["sh", "-c", "git-upload-pack ."],
    });
    expect(parseExtCommand("git %s a%%b", "git-receive-pack")).toEqual({
      argv: ["git", "receive-pack", "a%b"],
    });
  });

  it("keeps empty arguments of two spaces, a leading one, never a trailing one", () => {
    expect(parseExtCommand("a  b", "git-upload-pack").argv).toEqual(["a", "", "b"]);
    expect(parseExtCommand(" a", "git-upload-pack").argv).toEqual(["", "a"]);
    expect(parseExtCommand("a ", "git-upload-pack").argv).toEqual(["a"]);
  });

  it("takes %G and %V arguments out of argv", () => {
    expect(parseExtCommand("d %G/two.git %Vho% st", "git-upload-pack")).toEqual({
      argv: ["d"],
      gitRequest: { repository: "/two.git", vhost: "ho st" },
    });
    // %V alone sends nothing
    expect(parseExtCommand("d %Vh", "git-upload-pack")).toEqual({ argv: ["d"] });
  });

  it("dies on placeholders git refuses", () => {
    expect(() => parseExtCommand("d %x", "git-upload-pack")).toThrow(
      "fatal: Bad remote-ext placeholder '%x'.",
    );
    expect(() => parseExtCommand("d a%G", "git-upload-pack")).toThrow(
      "fatal: Bad remote-ext placeholder '%G'.",
    );
    expect(() => parseExtCommand("d %", "git-upload-pack")).toThrow(
      "fatal: remote-ext command has incomplete placeholder",
    );
  });
});

describe("the ext connector over a MessagePort", () => {
  it("runs the command through exec and writes %G's request first", async () => {
    const commands: ExtCommand[] = [];
    const received: Uint8Array[] = [];
    const transports = createDefaultTransports({
      extExec: async (command) => {
        commands.push(command);
        const { port1, port2 } = new MessageChannel();
        serveDuplexOverPort(port1, (input) =>
          (async function* () {
            for await (const chunk of input) {
              received.push(chunk);
              break;
            }
            yield new TextEncoder().encode("0000");
          })(),
        );
        port1.start();
        return port2;
      },
    });
    const url = parseGitUrl("ext::daemon %G/r.git %Vh");
    const connector = transports.resolve(url);
    expect(connector?.name).toBe("ext");
    const session = await connector?.connect({
      url,
      service: "git-upload-pack",
      protocolVersion: 2,
    });
    expect(commands).toEqual([
      {
        argv: ["daemon"],
        env: { GIT_EXT_SERVICE: "git-upload-pack", GIT_EXT_SERVICE_NOPREFIX: "upload-pack" },
      },
    ]);
    if (session?.kind !== "native") throw new Error("not a native session");
    const answer: Uint8Array[] = [];
    for await (const chunk of session.duplex) answer.push(chunk);
    await session.duplex.close?.();
    expect(new TextDecoder().decode(received[0])).toBe("0022git-upload-pack /r.git\0host=h\0");
    expect(new TextDecoder().decode(answer[0])).toBe("0000");
  });

  it("reports a command exec cannot start in git's lines", async () => {
    const transports = createDefaultTransports({
      extExec: async () => {
        throw new Error("error: cannot run nope: No such file or directory");
      },
    });
    const url = parseGitUrl("ext::nope");
    await expect(
      transports.resolve(url)?.connect({ url, service: "git-upload-pack", protocolVersion: 0 }),
    ).rejects.toThrow(
      "error: cannot run nope: No such file or directory\nfatal: Can't run specified command\n" +
        "fatal: Could not read from remote repository.",
    );
  });

  it("hands the local repository's GIT_DIR and directory to exec (#642)", async () => {
    const commands: ExtCommand[] = [];
    const transports = createDefaultTransports({
      extExec: async (command) => {
        commands.push(command);
        throw new Error("");
      },
    });
    const url = parseGitUrl("ext::cmd");
    const connector = transports.resolve(url);
    for (const localRepository of [
      { gitDir: ".git", cwd: "/w/repo" },
      { gitDir: "/w/c/.git" },
      {},
    ]) {
      await connector
        ?.connect({ url, service: "git-upload-pack", protocolVersion: 0, localRepository })
        .catch(() => undefined);
    }
    expect(commands.map((c) => [c.env.GIT_DIR, c.cwd])).toEqual([
      [".git", "/w/repo"],
      ["/w/c/.git", undefined],
      [undefined, undefined],
    ]);
  });
});
