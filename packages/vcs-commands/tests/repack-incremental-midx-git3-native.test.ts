/**
 * `git repack --write-midx=incremental` against git master as `$GIT3` (the git3-oracle workflow
 * builds it): t7705's twins (`repack-incremental-midx-native-support.ts`), refs on the files
 * backend. Skipped without `$GIT3`.
 *
 * The build's directory goes first on PATH before the support modules load: they read the
 * native git's version (ours follows 2.5x where it is one) when imported.
 */
import { dirname } from "node:path";
import { git3Binary } from "./native-git3.js";

const git3 = git3Binary();
if (git3) {
  process.env.PATH = `${dirname(git3)}:${process.env.PATH ?? ""}`;
  delete process.env.GIT_EXEC_PATH;
  process.env.GIT_DEFAULT_REF_FORMAT = "files";
}
const { incrementalMidxTwins } = await import("./repack-incremental-midx-native-support.js");

incrementalMidxTwins(
  "repack --write-midx=incremental twins under git master (t7705)",
  git3 ?? null,
);
