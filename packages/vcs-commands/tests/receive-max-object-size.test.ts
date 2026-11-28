/**
 * receive-pack's per-object limit (`ReceivePackConfig.maxObjectSize`, JGit's
 * `ReceivePack.setMaxObjectSizeLimit`, statewalker/webrun-vcs#382). git has no such setting, so
 * no git t/ test ports here: native git decides only the shape of the refusal, which is the one
 * its receive-pack gives when its child dies (`unpack index-pack abnormal exit` /
 * `unpack-objects abnormal exit`, every ref `unpacker error`), as for `receive.maxInputSize`.
 * Each case pushes one 64 KiB blob: native git to our git:// server serving a repository with
 * the limit (`servedRepositoryOf(opened, { host: { maxObjectSize } })`) and our client to a path
 * (`PushCommand.setLocalReceiveMaxObjectSize`), through index-pack (`receive.unpackLimit=1`) and
 * unpack-objects (`receive.unpackLimit=10000`).
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createBasePathResolver, serveGitConnection } from "@statewalker/vcs-transport";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openLocalRemote, remoteHookSession } from "../src/commands/local-transport.js";
import { type PushResult, servedRepositoryOf } from "../src/index.js";
import { startTcpServer } from "./native-connect-support.js";
import {
  describeGit,
  nativeAsync,
  nativeOutcome,
  ourOutcome,
  ours,
  receiveTwins,
  rootDir,
  source,
  stateOf,
} from "./receive-limits-native-support.js";

/** The blob each case pushes */
const BLOB_SIZE = 64 * 1024;

describeGit("receive-pack's per-object limit (maxObjectSize)", () => {
  // the scratch directory, its targets and native git's own receive-pack
  const { twins } = receiveTwins();
  /** The limit our git:// server gives the repository a request names (per test) */
  const limits = new Map<string, number>();
  let daemon: { port: number; close(): Promise<void> };

  beforeAll(async () => {
    const root = rootDir();
    const resolveRepository = createBasePathResolver({
      files: createNodeFilesApi({ rootDir: root }),
      exportAll: true,
      openRepository: async (gitDir) => {
        const host = await ours("host");
        const opened = await openLocalRemote(host.workingCopy, `..${gitDir}`).catch(
          () => undefined,
        );
        if (!opened) return undefined;
        const hooks = remoteHookSession(host.workingCopy, opened);
        const maxObjectSize = limits.get(gitDir.replace(/^\/+/, ""));
        return servedRepositoryOf(opened, {
          ...(hooks ? { hooks } : {}),
          ...(maxObjectSize !== undefined ? { host: { maxObjectSize } } : {}),
        });
      },
    });
    daemon = await startTcpServer((duplex) =>
      serveGitConnection({ duplex, resolveRepository, enableReceivePack: true }),
    );
  });

  afterAll(async () => {
    await daemon?.close();
  });

  /** Native git to our server (`d`) and our client to a path (`o`), both under `limit`. */
  const pushLimited = async (t: ReturnType<typeof twins>, limit: number | undefined) => {
    if (limit !== undefined) limits.set(`${t.k}/d/dst`, limit);
    const served = await nativeAsync(join(t.d, "src"), [
      "push",
      "--porcelain",
      `git://127.0.0.1:${daemon.port}/${t.k}/d/dst`,
      "HEAD:refs/heads/main",
    ]);
    const command = (await ours(`${t.k}/o/src`))
      .push()
      .setRemote("../dst")
      .setRefSpecs("HEAD:refs/heads/main");
    if (limit !== undefined) command.setLocalReceiveMaxObjectSize(limit);
    const mine: { result?: PushResult; error?: Error } = await command.call().then(
      (result) => ({ result }),
      (error: Error) => ({ error }),
    );
    return { served, mine };
  };

  /** Native git to native receive-pack at a path (`n`), the reference */
  const nativePush = (t: ReturnType<typeof twins>) =>
    nativeAsync(join(t.n, "src"), ["push", "--porcelain", "../dst", "HEAD:refs/heads/main"]);

  /** Quarantine directories left in a target's object store */
  const quarantines = (dst: string) =>
    readdirSync(join(dst, "objects")).filter((n) => n.startsWith("tmp_objdir"));

  for (const { child, unpackLimit } of [
    { child: "index-pack", unpackLimit: "1" },
    { child: "unpack-objects", unpackLimit: "10000" },
  ]) {
    // 16 MiB: more than the socket buffers hold, so the rest of the refused pack must be read
    // (git's client still writing it would see a reset and never read the report)
    for (const size of [BLOB_SIZE, 16 * 1024 * 1024])
      it(`a blob over the limit refuses the pack as git's ${child} death (no ref, nothing kept, ${size} bytes)`, async () => {
        const src = source(1, size);
        const t = twins(src, [["receive.unpackLimit", unpackLimit]]);
        const { served, mine } = await pushLimited(t, 16 * 1024);
        const theirs = nativeOutcome(served);
        // the refusal native git's receive-pack gives when its child dies: its own words only
        expect(theirs).toEqual({
          ok: false,
          porcelain: ["!\tHEAD:refs/heads/main\t[remote rejected] (unpacker error)"],
          remote: [],
          unpack: [`error: remote unpack failed: ${child} abnormal exit`],
        });
        expect(mine.error).toBeUndefined();
        expect(mine.result && ourOutcome(mine.result)).toEqual(theirs);
        for (const name of ["d", "o"] as const) {
          const dst = join(t[name], "dst");
          const state = stateOf(dst);
          expect(state.refs).toBe("");
          expect(state.objects).toEqual([]);
          expect(state.packs).toBe(0);
          expect(state.loose).toBe(false);
          expect(quarantines(dst)).toEqual([]);
        }
      });

    it(`the same push under the limit, or without one, is accepted (${child})`, async () => {
      for (const limit of [BLOB_SIZE + 1, undefined]) {
        const src = source(1, BLOB_SIZE);
        const t = twins(src, [["receive.unpackLimit", unpackLimit]]);
        const native = await nativePush(t);
        const { served, mine } = await pushLimited(t, limit);
        const theirs = nativeOutcome(native);
        expect(theirs.ok).toBe(true);
        expect(nativeOutcome(served)).toEqual(theirs);
        expect(mine.result && ourOutcome(mine.result)).toEqual(theirs);
        const state = stateOf(join(t.n, "dst"));
        expect(state.objects).toHaveLength(3);
        for (const name of ["d", "o"] as const) {
          const theirsState = stateOf(join(t[name], "dst"));
          expect(theirsState.refs).toEqual(state.refs);
          expect(theirsState.objects).toEqual(state.objects);
          expect(theirsState.packs).toBe(state.packs);
        }
      }
    });
  }

  it("no git config key sets the limit (git has none): a target's plausible keys change nothing", async () => {
    const src = source(1, BLOB_SIZE);
    const t = twins(src, [
      ["receive.maxObjectSize", "1"],
      ["receive.maxObjectSizeLimit", "1"],
      ["transfer.maxObjectSize", "1"],
      ["receive.unpackLimit", "1"],
    ]);
    const native = await nativePush(t);
    const { served, mine } = await pushLimited(t, undefined);
    const theirs = nativeOutcome(native);
    expect(theirs.ok).toBe(true);
    expect(nativeOutcome(served)).toEqual(theirs);
    expect(mine.result && ourOutcome(mine.result)).toEqual(theirs);
    const refs = stateOf(join(t.n, "dst")).refs;
    expect(refs).not.toBe("");
    for (const name of ["d", "o"] as const) expect(stateOf(join(t[name], "dst")).refs).toBe(refs);
  });
});
