/**
 * The options git's setup_revisions takes: revision.c's handle_revision_opt and
 * handle_revision_pseudo_opt, diff-merges.c's and diff.c's (diff_opt_parse), as git 2.56
 * names them.
 * Commands passing their arguments to setup_revisions (fast-export, history squash) refuse
 * an option of these they cannot apply yet as not supported, and keep git's own refusal
 * for any other option.
 *
 * ```ts
 * isRevisionOption("--reflog"); // true
 * isRevisionOption("--no-renames"); // true (diff.c's --renames, negated)
 * isRevisionOption("--use-bitmap-index"); // false (rev-list's own, not setup_revisions')
 * ```
 */

const REVISION_OPTIONS = new Set(
  (
    "abbrev abbrev-commit all all-match alternate-refs always ancestry-path author-date-order " +
    "basic-regexp bisect boundary branches cherry cherry-mark cherry-pick children count " +
    "date-order default dense do-walk encode-email-headers exclude-first-parent-only " +
    "exclude-hidden exclude-promisor-objects exclude expand-tabs extended-regexp first-parent " +
    "fixed-strings format full-diff full-history glob graph graph-indent graph-lane-limit " +
    "ignore-missing in-commit-order indexed-objects invert-grep left-only left-right log-size " +
    "max-count max-count-oldest max-parents maximal-only merge merges min-parents no-abbrev " +
    "no-abbrev-commit no-commit-id no-encode-email-headers no-expand-tabs no-graph " +
    "no-graph-indent no-kept-objects no-max-parents no-merges no-min-parents no-notes " +
    "no-show-signature no-standard-notes no-walk not notes objects objects-edge " +
    "objects-edge-aggressive oneline parents perl-regexp pretty reflog regexp-ignore-case " +
    "relative-date remotes remove-empty reverse right-only root show-linear-break show-notes " +
    "show-notes-by-default show-pulls show-signature simplify-by-decoration simplify-merges " +
    "skip sparse standard-notes tags topo-order unpacked verify-objects walk-reflogs " +
    "single-worktree filter no-filter after author before committer date encoding grep " +
    "grep-reflog max-age min-age since since-as-filter until stdin " +
    // diff-merges.c
    "cc dd remerge-diff diff-merges no-diff-merges combined-all-paths"
  ).split(" "),
);

/** diff.c's options (parse-options: `--no-<name>` negates them) */
const DIFF_OPTIONS = new Set(
  (
    "anchored binary break-rewrites check color color-moved color-moved-ws color-words " +
    "compact-summary cumulative default-prefix diff-algorithm diff-filter dirstat " +
    "dirstat-by-file dst-prefix exit-code ext-diff find-copies find-copies-harder find-object " +
    "find-renames follow full-index function-context histogram ignore-all-space " +
    "ignore-blank-lines ignore-cr-at-eol ignore-matching-lines ignore-space-at-eol " +
    "ignore-space-change ignore-submodules indent-heuristic inter-hunk-context " +
    "irreversible-delete ita-invisible-in-index ita-visible-in-index line-prefix max-depth " +
    "minimal name-only name-status no-patch no-prefix no-renames numstat " +
    "output-indicator-context output-indicator-new output-indicator-old patch patch-with-raw " +
    "patch-with-stat patience pickaxe-all pickaxe-regex quiet raw relative rename-empty " +
    "rotate-to shortstat skip-to src-prefix stat stat-count stat-graph-width stat-name-width " +
    "stat-width submodule summary text textconv unified word-diff word-diff-regex " +
    "ws-error-highlight output"
  ).split(" "),
);

/** revision.c's one-letter options, diff-merges.c's and diff.c's */
const REVISION_SHORT_OPTIONS = "EFPginrtv" + "cm" + "BCDGIMORSUWXablpsuwz";

/** Whether git's setup_revisions takes `arg` as an option (see the module's comment) */
export function isRevisionOption(arg: string): boolean {
  if (arg.startsWith("--")) {
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    if (REVISION_OPTIONS.has(name) || DIFF_OPTIONS.has(name)) return true;
    // parse-options' negations of diff.c's options (revision.c's `--no-*` are listed)
    return name.startsWith("no-") && DIFF_OPTIONS.has(name.slice(3));
  }
  return arg.length >= 2 && arg[0] === "-" && REVISION_SHORT_OPTIONS.includes(arg[1] as string);
}
