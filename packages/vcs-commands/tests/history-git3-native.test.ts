/**
 * `git history reword|split|fixup|drop|squash` against git master as `$GIT3` (the
 * git3-oracle workflow builds it): the twins of `history-native.test.ts` where CI's release
 * git may predate the command, plus `squash`, which only git master has (its twins run here
 * alone, never against the git on `PATH`). `git history` does not depend on `breakingChanges`;
 * the fixtures stay on the files ref backend. Skipped without `$GIT3`.
 */

import {
  hasHistorySquash,
  historySigns,
  historyTwins,
  type NativeGit,
} from "./history-native-support.js";
import { historySquashTwins } from "./history-squash-native-support.js";
import { git3Binary, nativeGit3Env } from "./native-git3.js";

const binary = git3Binary();
const native: NativeGit | undefined = binary ? { binary, env: nativeGit3Env } : undefined;

historyTwins(
  "git history under git master, native twins (t3451-history-reword.sh, t3452-history-split.sh, t3453-history-fixup.sh, t3454-history-drop.sh, t3455-history-squash.sh)",
  native,
  (h) =>
    historySquashTwins(h, !!native && hasHistorySquash(native), !!native && historySigns(native)),
);
