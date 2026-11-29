/**
 * `git history reword|split|fixup|drop` against the git on `PATH` (t3450, t3451, t3452, t3453, t3454): skipped when
 * that git has no `git history` (before 2.54, as the sandbox's 2.43). See
 * `history-native-support.ts`.
 */

import { hasHistory, historyTwins, type NativeGit } from "./history-native-support.js";
import { nativeGitAvailable, nativeGitEnv } from "./native-git-http-backend.js";

const native: NativeGit = { binary: "git", env: nativeGitEnv };

historyTwins(
  "git history, native twins (t3451-history-reword.sh, t3452-history-split.sh, t3453-history-fixup.sh, t3454-history-drop.sh)",
  nativeGitAvailable() && hasHistory(native) ? native : undefined,
);
