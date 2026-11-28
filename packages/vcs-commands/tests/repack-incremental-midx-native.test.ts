/**
 * `git repack --write-midx=incremental` against the git on PATH (2.55+; skipped before): t7705's
 * twins (`repack-incremental-midx-native-support.ts`).
 */
import { incrementalMidxTwins } from "./repack-incremental-midx-native-support.js";

incrementalMidxTwins("repack --write-midx=incremental twins (t7705)");
