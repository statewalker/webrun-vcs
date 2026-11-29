/**
 * `repack --write-midx` with `repack.midxMustContainCruft=false` outside a geometric repack, against
 * git master as `$GIT3` (`repack-midx-cruft-native-support.ts`), refs on the files backend.
 * Skipped without `$GIT3`.
 *
 * The build's directory goes first on PATH before the support module loads.
 */
import { dirname } from "node:path";
import { git3Binary } from "./native-git3.js";

const git3 = git3Binary();
if (git3) {
  process.env.PATH = `${dirname(git3)}:${process.env.PATH ?? ""}`;
  delete process.env.GIT_EXEC_PATH;
  process.env.GIT_DEFAULT_REF_FORMAT = "files";
}
const { midxCruftTwins } = await import("./repack-midx-cruft-native-support.js");

midxCruftTwins(
  "repack --write-midx and cruft packs, non-geometric, under git master (t7704)",
  git3 ?? null,
);
