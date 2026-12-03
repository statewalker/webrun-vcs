/**
 * RevListCommand - `git log` / `git rev-list` over revision arguments: ranges (`a..b`,
 * `a...b`), exclusions (`^a`, `--not`) and parent shorthands (`x^@`, `x^!`, `x^-<n>`),
 * read as git's `handle_revision_arg` reads them (see `revision-range.ts`), walked by
 * {@link LogCommand}.
 *
 * @example
 * ```typescript
 * // git log --format=%H main...feat
 * for await (const commit of await git.revList().addRevision("main...feat").call()) {
 *   console.log(commit.id);
 * }
 * // git rev-list v1.0..HEAD --not release
 * const range = git.revList().addRevision("v1.0..HEAD").addRevision("--not").addRevision("release");
 * const { entries } = await range.resolve(); // what was included and excluded
 * ```
 */

import {
  listObjects,
  ObjectFilterError,
  type ObjectId,
  parseObjectFilter,
  type ResolvedObjectFilter,
  resolveObjectFilter,
} from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { sparseFilterMatcher } from "@statewalker/vcs-working-tree";

import { GitApiError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import {
  BisectGraph,
  type BisectPending,
  estimateBisectSteps,
  FIND_BISECTION_ALL,
  FIND_BISECTION_FIRST_PARENT_ONLY,
  findBisection,
} from "./bisect/index.js";
import type { DiffTextOptions } from "./diff-command.js";
import { readObjectBytes } from "./fast-export/fast-stream-support.js";
import { LogCommand, type LogOrder, type LogResult, RevFilter } from "./log-command.js";
import type { LogOutputOptions } from "./log-output.js";
import { objectDiskInfoOf } from "./object-disk-info.js";
import { parsePathspecItem, treeEntryInteresting, treePathspec } from "./pathspec.js";
import { formatRefDecorations, type RefDecorations } from "./pretty-format.js";
import { humaniseBytes } from "./range-diff/index.js";
import type { CommitFilter, GrepPatternType } from "./rev-filter/index.js";
import { revisionMergeBases } from "./rev-parse-command.js";
import { parseRevisionAndPathArgs, type RevisionAndPathArgs } from "./revision-filenames.js";
import {
  type ParsedRevisionArgs,
  parseRevisionArgs,
  type RefTip,
  type RevisionArg,
  type RevisionArgEntry,
} from "./revision-range.js";

/**
 * Commits reachable from the included revisions and not from the excluded ones, the set
 * `git log <revisions> --` lists. It reads its arguments as `git log` does, not as
 * `git rev-list` does: without revisions (or with nothing but `--not`, which names none) it
 * lists HEAD's history, where `git rev-list` prints its usage; with only exclusions (`^main`)
 * it lists nothing, as git does.
 *
 * The commits come in `git log`'s order: {@link LogCommand}'s walk is git's (newest commit
 * date first, `limit_list` when revisions are excluded).
 *
 * Throws `RevisionError` with git's lines for an argument that names nothing
 * (`fatal: bad revision 'x'`, as `git log x --`).
 */
export class RevListCommand extends GitCommand<AsyncIterable<LogResult>> {
  private readonly revisions: RevisionArg[] = [];
  private readonly mixed: string[] = [];
  private committish = true;
  private ignoreMissing = false;
  private logConfig = false;
  private readonly configure: ((log: LogCommand) => void)[] = [];
  /** The paths of {@link addPath}, for `--bisect`'s walk */
  private readonly ownPaths: string[] = [];
  private firstParent = false;
  private bisect?: "bisect" | "vars";
  /** `--bisect-all` (git's bisect_find_all and BISECT_SHOW_ALL) */
  private bisectAll = false;
  private exitStatus = 0;
  /** What {@link prepare} gave the log: the commits and paths, for `--bisect` */
  private prepared?: { pending: BisectPending[]; paths: string[] };
  /** The revisions {@link prepare} read, in git's pending order (for `--objects`) */
  private resolvedEntries?: readonly RevisionArgEntry[];
  /** The log that walks for this command, once called */
  private log?: LogCommand;
  /** `-g`: the revisions name reflogs to walk */
  private walkReflogs = false;
  /** What reading the revisions printed (`warning:` lines) */
  private warnings: string[] = [];
  /** `--left-right`, for rev-list's marks */
  private leftRight = false;
  /** `--cherry-mark` (or `--cherry`), for rev-list's marks */
  private cherryMark = false;
  /** `--count` */
  private count = false;
  /** `--parents`: rev-list prints each commit's parents after it */
  private printParents = false;
  /** `--ancestry-path=<commit>` revisions, resolved when called */
  private readonly ancestryPaths: string[] = [];
  /** `--objects` */
  private objects = false;
  /** `--disk-usage` (true) or `--disk-usage=<format>` (its format, checked when called) */
  private diskUsage: boolean | string = false;
  /** `--filter=<spec>` */
  private filterSpec?: string;
  /** `--use-bitmap-index` */
  private useBitmapIndex = false;
  /** Whether an option changing which commits the walk shows was given */
  private walkLimited = false;

  /** What git prints while reading replace refs and grafts (see GitCommand). */
  override async replacementMessages(): Promise<string[]> {
    const own = await super.replacementMessages();
    return own.length > 0 || !this.log ? own : this.log.replacementMessages();
  }

  /**
   * A revision argument: `HEAD`, `^v1`, `a..b`, `a...b`, `x^@`, `x^!`, `x^-2`, `--not`, or a
   * ref option: `--all`, `--branches[=<pattern>]`, `--tags[=<pattern>]`,
   * `--remotes[=<pattern>]`, `--glob=<pattern>`, `--exclude=<pattern>` (`--glob` and
   * `--exclude` also take their pattern as the next argument). As in git, an `--exclude`
   * applies to the next ref option only (`--all`, `--branches`, ...), which clears it.
   *
   * @example
   * ```typescript
   * // git rev-list --exclude='*\/*' --branches --not --tags=v1*
   * git.revList().addRevision("--exclude=*\/*").addRevision("--branches")
   *   .addRevision("--not").addRevision("--tags=v1*");
   * ```
   */
  addRevision(revision: string): this {
    this.checkCallable();
    this.revisions.push(revision);
    return this;
  }

  /**
   * `-g` / `--walk-reflogs`: each revision names a reflog to walk (`HEAD`, `main@{2}`,
   * `HEAD@{now}`; HEAD without one) instead of history: the commits come newest entry first,
   * each with its entry ({@link callLogText} prints them as `git log -g`). As git, an excluded
   * revision (`^a`, `a..b`) dies (`cannot walk reflogs for a`), and so do a sorted walk and
   * `--reverse` (see `LogCommand.addReflogWalk`).
   *
   * @example
   * ```typescript
   * // git log -g --oneline main
   * await git.revList().setWalkReflogs(true).addRevision("main").callLogText({ oneline: true });
   * ```
   */
  setWalkReflogs(walk: boolean): this {
    this.checkCallable();
    this.walkReflogs = walk;
    return this;
  }

  /** The git version to follow where versions differ (see `LogCommand.setCompatibility`). */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.configure.push((log) => log.setCompatibility(version));
    return this;
  }

  /** `--grep-reflog=<pattern>` (see `LogCommand.addGrepReflog`). */
  addGrepReflog(pattern: string): this {
    return this.configured((log) => log.addGrepReflog(pattern));
  }

  /**
   * What git printed on stderr while reading the revisions and still went on (`warning: log
   * for 'HEAD' only goes back to ...`), then what the log printed there (see
   * `LogCommand.warnings`: the mailmap's errors), once called.
   */
  getWarnings(): string[] {
    return [...this.warnings, ...(this.log?.warnings ?? [])];
  }

  /** `--all`: every ref under `refs/` (in name order), then HEAD. */
  addAll(): this {
    return this.addRevision("--all");
  }

  /** `--branches[=<pattern>]`: the branches (matching the pattern, `refs/heads/` implied). */
  addBranches(pattern?: string): this {
    return this.addRevision(pattern === undefined ? "--branches" : `--branches=${pattern}`);
  }

  /** `--tags[=<pattern>]`: the tags (matching the pattern, `refs/tags/` implied). */
  addTags(pattern?: string): this {
    return this.addRevision(pattern === undefined ? "--tags" : `--tags=${pattern}`);
  }

  /** `--remotes[=<pattern>]`: the remote-tracking refs (matching, `refs/remotes/` implied). */
  addRemotes(pattern?: string): this {
    return this.addRevision(pattern === undefined ? "--remotes" : `--remotes=${pattern}`);
  }

  /**
   * `--glob=<pattern>`: the refs matching the pattern (`refs/` implied when it does not start
   * so, `/*` appended when it has no glob character).
   */
  addGlob(pattern: string): this {
    return this.addRevision(`--glob=${pattern}`);
  }

  /** `--exclude=<pattern>`: refs the next ref option leaves out. */
  addExclude(pattern: string): this {
    return this.addRevision(`--exclude=${pattern}`);
  }

  /**
   * `--stdin` with what it reads, at this place among the revisions: one revision per line
   * up to an empty line, `--not` and the ref options among them (a `--not` there flips only
   * the lines after it), and after a `--` line, paths.
   *
   * @example
   * ```typescript
   * // printf 'main\n--not\nv1\n' | git rev-list --stdin
   * await git.revList().addStdin("main\n--not\nv1\n").callText();
   * ```
   */
  addStdin(text: string): this {
    this.checkCallable();
    this.revisions.push({ stdin: text });
    return this;
  }

  /** `--topo-order`, `--date-order`, `--author-date-order` (see `LogCommand.setOrder`). */
  setOrder(order: LogOrder | undefined): this {
    return this.configured((log) => log.setOrder(order));
  }

  /** `--no-merges`: commits with more than one parent left out. */
  setNoMerges(noMerges: boolean): this {
    return this.configured((log) => {
      if (noMerges) log.setRevFilter(RevFilter.NO_MERGES);
    });
  }

  /** The options of the diffs {@link callLogText} prints (see `LogCommand.setDiffOptions`). */
  setDiffOptions(options: DiffTextOptions): this {
    return this.configured((log) => log.setDiffOptions(options));
  }

  /** `--reverse` (see `LogCommand.setReverse`). */
  setReverse(reverse: boolean): this {
    return this.configured((log) => log.setReverse(reverse));
  }

  /** `--boundary` (see `LogCommand.setBoundary`). */
  setBoundary(boundary: boolean): this {
    return this.configured((log) => log.setBoundary(boundary));
  }

  /** `--left-right` (see `LogCommand.setLeftRight`): rev-list prints `<<id>` and `><id>`. */
  setLeftRight(leftRight: boolean): this {
    this.leftRight = leftRight;
    return this.configured((log) => log.setLeftRight(leftRight));
  }

  /** `--left-only` (see `LogCommand.setLeftOnly`). */
  setLeftOnly(leftOnly: boolean): this {
    return this.configured((log) => log.setLeftOnly(leftOnly));
  }

  /** `--right-only` (see `LogCommand.setRightOnly`). */
  setRightOnly(rightOnly: boolean): this {
    return this.configured((log) => log.setRightOnly(rightOnly));
  }

  /** `--cherry-pick` (see `LogCommand.setCherryPick`). */
  setCherryPick(cherryPick: boolean): this {
    return this.configured((log) => log.setCherryPick(cherryPick));
  }

  /**
   * `--cherry-mark` (see `LogCommand.setCherryMark`): rev-list prints `=<id>` for the commits
   * the other side has, `+<id>` for the others (unless `--left-right` marks them).
   */
  setCherryMark(cherryMark: boolean): this {
    this.cherryMark = cherryMark;
    return this.configured((log) => log.setCherryMark(cherryMark));
  }

  /** `--cherry` (see `LogCommand.setCherry`). */
  setCherry(cherry: boolean): this {
    if (cherry) this.cherryMark = true;
    return this.configured((log) => log.setCherry(cherry));
  }

  /**
   * `--count`: {@link callText} prints how many commits it would list instead: `<n>`;
   * `<left>\t<right>` with `--left-right`; `<n>\t<same>` with `--cherry-mark`; all three
   * with both (builtin/rev-list.c).
   *
   * @example
   * ```typescript
   * // git rev-list --count --left-right main...topic
   * await git.revList().addRevision("main...topic").setLeftRight(true).setCount(true).callText();
   * // "2\t3\n"
   * ```
   */
  setCount(count: boolean): this {
    this.checkCallable();
    this.count = count;
    return this;
  }

  /**
   * `--objects`: after the commits, {@link callText} lists the tags, trees and blobs the walk
   * reaches as `<id> <name>` (list-objects.c's order: the objects given, then each shown
   * commit's tree depth first, pruned by the paths; a root tree named ""), and
   * {@link setCount}/{@link setDiskUsage} count them too.
   *
   * @example
   * ```typescript
   * // git rev-list --objects v1..main -- src
   * await git.revList().addArgument("v1..main").addArgument("--").addArgument("src")
   *   .setObjects(true).callText();
   * ```
   */
  setObjects(objects: boolean): this {
    this.checkCallable();
    this.objects = objects;
    return this;
  }

  /**
   * `--disk-usage` (`true`) or `--disk-usage=<format>` (its format): {@link callText} prints,
   * instead of the list, the bytes on disk of the objects the walk shows (the commits, and
   * with {@link setObjects} every listed object; each counted once, as a pack entry or a loose
   * file), as `<n>`, or with `"human"` in git's units (`1.50 KiB`, `12 bytes`). Any other
   * format dies as git's option parsing does.
   *
   * @example
   * ```typescript
   * // git rev-list --disk-usage=human --objects --all
   * await git.revList().addRevision("--all").setObjects(true).setDiskUsage("human").callText();
   * // "3.04 KiB\n"
   * ```
   */
  setDiskUsage(diskUsage: boolean | string): this {
    this.checkCallable();
    this.diskUsage = diskUsage;
    return this;
  }

  /**
   * `--filter=<spec>` (`--no-filter` with undefined): a partial clone filter of the objects
   * {@link setObjects} counts (list-objects-filter.c); git dies without `--objects`.
   */
  setFilter(spec: string | undefined): this {
    this.checkCallable();
    this.filterSpec = spec;
    return this;
  }

  /**
   * `--use-bitmap-index`: {@link setObjects}' objects come from the reachability bitmap when
   * the walk allows it, which counts exactly what the wants reach and the haves do not (the
   * plain walk may count more of a range's trees and blobs, as git's does).
   */
  setUseBitmapIndex(use: boolean): this {
    this.checkCallable();
    this.useBitmapIndex = use;
    return this;
  }

  /** `--full-history` (see `LogCommand.setFullHistory`). */
  setFullHistory(fullHistory: boolean): this {
    return this.configured((log) => log.setFullHistory(fullHistory));
  }

  /** `--simplify-merges` (see `LogCommand.setSimplifyMerges`). */
  setSimplifyMerges(simplify: boolean): this {
    return this.configured((log) => log.setSimplifyMerges(simplify));
  }

  /** `--simplify-by-decoration` (see `LogCommand.setSimplifyByDecoration`). */
  setSimplifyByDecoration(simplify: boolean): this {
    return this.configured((log) => log.setSimplifyByDecoration(simplify));
  }

  /** `--dense` (true) / `--sparse` (false) (see `LogCommand.setDense`). */
  setDense(dense: boolean): this {
    return this.configured((log) => log.setDense(dense));
  }

  /** `--show-pulls` (see `LogCommand.setShowPulls`). */
  setShowPulls(showPulls: boolean): this {
    return this.configured((log) => log.setShowPulls(showPulls));
  }

  /**
   * `--parents` (see `LogCommand.setParents`): {@link callText} prints each commit's parents
   * after its id, as git rev-list does.
   */
  setParents(parents: boolean): this {
    this.printParents = parents;
    return this.configured((log) => log.setParents(parents));
  }

  /** `--ancestry-path` (see `LogCommand.setAncestryPath`). */
  setAncestryPath(ancestryPath: boolean): this {
    return this.configured((log) => log.setAncestryPath(ancestryPath));
  }

  /**
   * `--ancestry-path=<commit>` (see `LogCommand.addAncestryPath`): a revision naming a commit
   * (`could not get commit for --ancestry-path argument <revision>` otherwise).
   */
  addAncestryPath(revision: string): this {
    this.checkCallable();
    this.ancestryPaths.push(revision);
    return this;
  }

  /** `--source` (`git log`'s; see `LogCommand.setSource`). */
  setSource(source: boolean): this {
    return this.configured((log) => log.setSource(source));
  }

  /** `--since=<seconds>` / `--max-age` (see `LogCommand.setSince`). */
  setSince(timestamp: number): this {
    return this.configured((log) => log.setSince(timestamp));
  }

  /** `--until=<seconds>` / `--min-age` (see `LogCommand.setUntil`). */
  setUntil(timestamp: number): this {
    return this.configured((log) => log.setUntil(timestamp));
  }

  /**
   * `--bisect` (`"bisect"`): {@link callText} prints the commit halfway between the included
   * and the excluded ones, as bisect.c's find_bisection picks it; `--bisect-vars`
   * (`"vars"`): the shell variables `git bisect` reads (`bisect_rev='<id>'`, `bisect_nr`,
   * `bisect_good`, `bisect_bad`, `bisect_all`, `bisect_steps`). Paths and `--first-parent`
   * apply; the order, `-n` and `--boundary` do not.
   */
  setBisect(mode: "bisect" | "vars" | undefined): this {
    this.checkCallable();
    this.bisect = mode;
    return this;
  }

  /**
   * `--bisect-all`: {@link callText} lists every commit find_bisection weighed, nearest to
   * halfway first, each with git's decorations (the refs', then `dist=<n>`: ` (tag: v1,
   * dist=2)`); with {@link setBisect} `"vars"` the listing comes before a `------` line and
   * the variables, whose `bisect_rev` is the first one listed. With {@link setObjects}, the
   * objects of the commits listed follow them.
   */
  setBisectAll(all: boolean): this {
    this.checkCallable();
    this.bisectAll = all;
    return this;
  }

  /**
   * git rev-list's exit status after {@link callText}: 0, or 1 where `--bisect-vars` found no
   * commit to test.
   */
  getExitStatus(): number {
    return this.exitStatus;
  }

  /** `--skip=<n>`. */
  setSkip(skip: number): this {
    return this.configured((log) => log.setSkip(skip));
  }

  /**
   * An argument of `git log <args>` as given on its command line, revisions and paths mixed
   * (after the revisions of {@link addRevision}): `--` separates them; without it each
   * revision must not also name a file (`fatal: ambiguous argument 'x': both revision and
   * filename`), and from the first argument that is no revision on all are paths that must
   * exist (`fatal: path 'x' does not exist in 'HEAD'`, `fatal: ambiguous argument 'x':
   * unknown revision or path not in the working tree.`, ...), as git checks them.
   *
   * @example
   * ```typescript
   * // git log main a.txt
   * await git.revList().addArgument("main").addArgument("a.txt").call();
   * ```
   */
  addArgument(arg: string): this {
    this.checkCallable();
    this.mixed.push(arg);
    return this;
  }

  /** `--ignore-missing`: revisions that name nothing are skipped instead of dying. */
  setIgnoreMissing(ignore: boolean): this {
    this.checkCallable();
    this.ignoreMissing = ignore;
    return this;
  }

  /**
   * Read plain revisions as committishes, as `git log` does (the default), or as given, as
   * `git rev-list` does (it matters only to an abbreviated id that names several objects).
   */
  setCommittish(committish: boolean): this {
    this.checkCallable();
    this.committish = committish;
    return this;
  }

  /** At most this many commits (`-n`). */
  setMaxCount(maxCount: number): this {
    this.checkCallable();
    this.configure.push((log) => log.setMaxCount(maxCount));
    return this;
  }

  /** Follow first parents only (`--first-parent`). */
  setFirstParent(firstParent: boolean): this {
    this.checkCallable();
    this.firstParent = firstParent;
    this.configure.push((log) => log.setFirstParent(firstParent));
    return this;
  }

  /** Only commits that change `path` (a pathspec element, as `LogCommand.addPath`). */
  addPath(path: string): this {
    this.checkCallable();
    this.ownPaths.push(path);
    this.configure.push((log) => log.addPath(path));
    return this;
  }

  /** `--grep=<pattern>` (see `LogCommand.addGrep`). */
  addGrep(pattern: string): this {
    return this.configured((log) => log.addGrep(pattern));
  }

  /** `--author=<pattern>` (see `LogCommand.addAuthor`). */
  addAuthor(pattern: string): this {
    return this.configured((log) => log.addAuthor(pattern));
  }

  /** `--committer=<pattern>` (see `LogCommand.addCommitter`). */
  addCommitter(pattern: string): this {
    return this.configured((log) => log.addCommitter(pattern));
  }

  /** `--all-match`. */
  setAllMatch(allMatch: boolean): this {
    return this.configured((log) => log.setAllMatch(allMatch));
  }

  /** `--invert-grep`. */
  setInvertGrep(invert: boolean): this {
    return this.configured((log) => log.setInvertGrep(invert));
  }

  /** `-i` / `--regexp-ignore-case`. */
  setRegexpIgnoreCase(ignoreCase: boolean): this {
    return this.configured((log) => log.setRegexpIgnoreCase(ignoreCase));
  }

  /** `--basic-regexp`, `-E`, `-F` or `-P` (see `LogCommand.setPatternType`). */
  setPatternType(type: GrepPatternType): this {
    return this.configured((log) => log.setPatternType(type));
  }

  /** `--use-mailmap` / `--no-mailmap` for `--author`/`--committer` (`git log`'s). */
  setUseMailmap(use: boolean): this {
    return this.configured((log) => log.setUseMailmap(use));
  }

  /**
   * Whether `git log`'s configuration applies to the patterns (`grep.patternType`,
   * `grep.extendedRegexp`, `log.mailmap`). Default false, as `git rev-list`, which reads none
   * of it; true reads the revisions' patterns as `git log` does.
   */
  setLogConfig(read: boolean): this {
    this.checkCallable();
    this.logConfig = read;
    return this;
  }

  /** A filter of the commits listed (see `CommitFilters`). */
  addCommitFilter(filter: CommitFilter): this {
    return this.configured((log) => log.addCommitFilter(filter));
  }

  private configured(step: (log: LogCommand) => void): this {
    this.checkCallable();
    this.configure.push(step);
    this.walkLimited = true;
    return this;
  }

  /**
   * The revisions read: what is included and excluded, in git's pending order, and the
   * paths among the arguments of {@link addArgument}.
   */
  async resolve(): Promise<RevisionAndPathArgs> {
    const resolver = this.revisionResolver();
    let tips: Promise<RefTip[]> | undefined;
    const options = {
      committish: this.committish,
      ...(this.ignoreMissing ? { ignoreMissing: true } : {}),
      mergeBases: (a: string, b: string) => revisionMergeBases(this.walkCommits, a, b),
      refs: () => {
        tips ??= this.refTips();
        return tips;
      },
      head: async () => (await this.refsStore.resolve("HEAD").catch(() => undefined))?.objectId,
    };
    const parsed: ParsedRevisionArgs = await parseRevisionArgs(resolver, this.revisions, options);
    const stdinPaths = parsed.stdinPaths ?? [];
    if (this.mixed.length === 0) return { ...parsed, paths: stdinPaths };
    const more = await parseRevisionAndPathArgs(
      resolver,
      this.mixed,
      this.argumentFiles(),
      options,
    );
    return {
      entries: [...parsed.entries, ...more.entries],
      warnings: resolver.warnings,
      inputGiven: !!parsed.inputGiven || !!more.inputGiven,
      paths: [...stdinPaths, ...more.paths],
    };
  }

  /** The refs under `refs/` in name order (refs_for_each_ref), symbolic ones resolved. */
  private async refTips(): Promise<RefTip[]> {
    const tips: { key: Uint8Array; name: string; id: ObjectId }[] = [];
    for await (const ref of this.refsStore.list()) {
      if (!ref.name.startsWith("refs/")) continue;
      let id = "objectId" in ref ? ref.objectId : undefined;
      if (!id) id = (await this.refsStore.resolve(ref.name).catch(() => undefined))?.objectId;
      if (id) tips.push({ key: encodeGitPath(ref.name), name: ref.name, id });
    }
    tips.sort((a, b) => compareBytes(a.key, b.key));
    return tips.map(({ name, id }) => ({ name, id }));
  }

  async call(): Promise<AsyncIterable<LogResult>> {
    const log = await this.prepare();
    return log ? log.call() : empty();
  }

  /**
   * `git rev-list <revisions>`'s output: each commit's id on a line after its mark
   * (get_revision_mark): `-` for a boundary commit (`--boundary`), `=` for one the other
   * side has (`--cherry-mark`), `<`/`>` by side (`--left-right`), `+` for the others under
   * `--cherry-mark`. With {@link setCount}, the counts instead.
   */
  async callText(): Promise<string> {
    const human = this.checkDiskUsage();
    if (this.filterSpec !== undefined && !this.objects) {
      throw new GitApiError("fatal: object filtering requires --objects", { exitCode: 128 });
    }
    if (this.diskUsage !== false) return this.diskUsageText(human);
    if (this.objects && !this.bisect && !this.bisectAll) return this.objectsText();
    let out = "";
    // git rev-list has no default revision: nothing given, nothing listed
    const log = await this.prepare(false);
    if (this.bisect || this.bisectAll) return this.bisectText(log);
    let left = 0;
    let right = 0;
    let same = 0;
    if (log) {
      for await (const commit of await log.call()) {
        if (this.count) {
          if (commit.patchSame) same++;
          else if (commit.left) left++;
          else right++;
          continue;
        }
        const parents = this.printParents ? commit.parents.map((p) => ` ${p}`).join("") : "";
        out += `${this.revisionMark(commit)}${commit.id}${parents}\n`;
      }
    }
    if (!this.count) return out;
    if (this.leftRight && this.cherryMark) return `${left}\t${right}\t${same}\n`;
    if (this.leftRight) return `${left}\t${right}\n`;
    if (this.cherryMark) return `${left + right}\t${same}\n`;
    return `${left + right}\n`;
  }

  /** `--disk-usage=<format>` as builtin/rev-list.c reads it: whether it asks for `human`. */
  private checkDiskUsage(): boolean {
    if (typeof this.diskUsage !== "string") return false;
    if (this.diskUsage === "human") return true;
    throw new GitApiError(
      `fatal: invalid value for '--disk-usage=<format>': '${this.diskUsage}', the only allowed format is 'human'`,
      { exitCode: 128 },
    );
  }

  /**
   * `--disk-usage`: the bytes on disk of what the walk shows (show_commit and show_object's
   * get_object_disk_usage), printed by print_disk_usage.
   */
  private async diskUsageText(human: boolean): Promise<string> {
    const info = await objectDiskInfoOf(this._workingCopy);
    let total = 0;
    const add = async (id: ObjectId) => {
      const size = await info.diskSize(id);
      if (size === undefined) {
        throw new GitApiError(`fatal: unable to get disk usage of ${id}`, { exitCode: 128 });
      }
      total += size;
    };
    if (this.objects) {
      const { commits, objects } = await this.objectListing();
      for (const commit of commits) await add(commit.id);
      for (const o of objects) await add(o.id);
    } else {
      const log = await this.prepare(false);
      if (log) for await (const commit of await log.call()) await add(commit.id);
    }
    return `${human ? humaniseBytes(BigInt(total)) : total}\n`;
  }

  /**
   * `git rev-list --objects`'s output (builtin/rev-list.c's show_commit and show_object):
   * the walk's commits as without `--objects`, then each tag, tree and blob as
   * `show_object_with_name` prints it, `<id> <name>` (the name cut at its first newline:
   * a tag's `tag` name, a tree or blob's path, empty for a root tree). With {@link setCount},
   * how many commits and objects that lists.
   */
  private async objectsText(): Promise<string> {
    if (this.count && (this.leftRight || this.cherryMark)) {
      throw new GitApiError(
        "rev-list --objects --count is supported without --left-right and --cherry-mark",
      );
    }
    const { commits, objects } = await this.objectListing();
    if (this.count) return `${commits.length + objects.length}\n`;
    let out = "";
    for (const commit of commits) {
      const parents = this.printParents ? commit.parents.map((p) => ` ${p}`).join("") : "";
      out += `${this.revisionMark(commit)}${commit.id}${parents}\n`;
    }
    for (const { id, name } of objects) out += `${id} ${objectLine(name)}\n`;
    return out;
  }

  /**
   * `--objects`' walk (list-objects.c's traverse_commit_list over the revision walk): the
   * commits the walk shows, then the tags, trees and blobs given (git's pending objects, in
   * the order given) and each shown commit's tree, depth first in tree order, limited by the
   * pathspec, without what the trees of the uninteresting parents hold
   * (mark_edges_uninteresting); through the bitmap under {@link setUseBitmapIndex} where
   * git's prepare_bitmap_walk would answer (revisions alone, no walk options).
   */
  private async objectListing(
    /** The commits find_bisection kept (the walk already prepared): listed in its place */
    chosen?: readonly ObjectId[],
  ): Promise<{
    commits: LogResult[];
    objects: { id: ObjectId; name: string }[];
  }> {
    const store = this._workingCopy.history.objects;
    if (!store) throw new GitApiError("rev-list --objects needs the object store");
    if (this.walkReflogs) {
      throw new GitApiError("rev-list --objects is not supported with --walk-reflogs");
    }
    const plain = !this.walkLimited && this.mixed.length === 0 && !chosen;
    const log = chosen ? undefined : await this.prepare(false);
    const commits: LogResult[] = [];
    if (log) for await (const commit of await log.call()) commits.push(commit);
    const entries = this.resolvedEntries ?? [];
    const wants: ObjectId[] = [];
    const haves: ObjectId[] = [];
    const tipPaths = new Map<ObjectId, string>();
    // an object given twice is named by its first pending entry (the later one is SEEN)
    const named = new Set<ObjectId>();
    for (const entry of entries) {
      (entry.exclude ? haves : wants).push(entry.id);
      if (entry.exclude || named.has(entry.id)) continue;
      named.add(entry.id);
      if (entry.path !== undefined) tipPaths.set(entry.id, entry.path);
    }
    if (wants.length === 0) return { commits, objects: [] };
    const filter = await this.resolvedFilter();
    const paths = this.prepared?.paths ?? [];
    let entryInteresting: Parameters<typeof listObjects>[1]["entryInteresting"];
    if (paths.length > 0) {
      if (filter) {
        throw new GitApiError("rev-list --objects --filter is not supported with paths");
      }
      const items = paths.map((p) => parsePathspecItem(p));
      // parse_pathspec: only exclusions match everything else
      if (items.every((i) => i.exclude)) items.push(parsePathspecItem("."));
      // list-objects.c asks revs->diffopt.pathspec, which nothing made recursive
      const ps = { ...treePathspec(items), recursive: false };
      entryInteresting = (tree, start, end, mode, base) =>
        treeEntryInteresting(ps, tree, start, end, mode, base);
    }
    const bitmap =
      this.useBitmapIndex && plain
        ? await this._workingCopy.history.packs?.bitmap?.().catch(() => undefined)
        : undefined;
    const objects: { id: ObjectId; name: string }[] = [];
    for await (const o of listObjects(store, {
      wants,
      haves,
      ...(tipPaths.size > 0 ? { tipPaths } : {}),
      ...(filter ? { filter } : {}),
      ...(bitmap
        ? { bitmap }
        : { commits: chosen ?? commits.filter((c) => !c.boundary).map((c) => c.id) }),
      ...(entryInteresting ? { entryInteresting } : {}),
    })) {
      if (o.type === "commit") continue;
      const name = o.type === "tag" ? await this.tagName(o.id) : (o.path ?? "");
      objects.push({ id: o.id, name });
    }
    return { commits, objects };
  }

  /** An annotated tag's `tag` header (the name git's handle_commit gives the pending tag) */
  private async tagName(id: ObjectId): Promise<string> {
    const store = this._workingCopy.history.objects;
    const raw = store ? await readObjectBytes(store, id) : undefined;
    if (!raw) return "";
    const text = decodeGitPath(raw.bytes);
    const end = text.indexOf("\n\n");
    const header = end < 0 ? text : text.slice(0, end);
    for (const line of header.split("\n")) if (line.startsWith("tag ")) return line.slice(4);
    return "";
  }

  /** `--filter=<spec>` parsed, a `sparse:oid` blob read (git dies on a bad one). */
  private async resolvedFilter(): Promise<ResolvedObjectFilter | undefined> {
    if (this.filterSpec === undefined) return undefined;
    let parsed: ReturnType<typeof parseObjectFilter>;
    try {
      parsed = parseObjectFilter(this.filterSpec);
    } catch (error) {
      if (error instanceof ObjectFilterError) {
        throw new GitApiError(`fatal: ${error.message}`, { exitCode: 128 });
      }
      throw error;
    }
    return resolveObjectFilter(parsed, async (name) => {
      const resolver = this.revisionResolver();
      const id = await resolver.resolve(name).catch(() => undefined);
      const object = id !== undefined ? await this.loadBlobText(id) : undefined;
      if (object === undefined) {
        throw new GitApiError(`fatal: unable to access sparse blob in '${name}'`, {
          exitCode: 128,
        });
      }
      return sparseFilterMatcher(object);
    });
  }

  /** A blob's content as text, undefined when `id` names no blob. */
  private async loadBlobText(id: ObjectId): Promise<string | undefined> {
    const blobs = this._workingCopy.history.blobs;
    if (!(await blobs.has(id).catch(() => false))) return undefined;
    const chunks: Uint8Array[] = [];
    for await (const chunk of (await blobs.load(id)) ?? []) chunks.push(chunk);
    let length = 0;
    for (const c of chunks) length += c.length;
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    return new TextDecoder().decode(bytes);
  }

  /** revision.c's get_revision_mark for rev-list (no graph). */
  private revisionMark(commit: LogResult): string {
    if (commit.boundary) return "-";
    if (commit.patchSame) return "=";
    if (this.leftRight) return commit.left ? "<" : ">";
    if (this.cherryMark) return "+";
    return "";
  }

  /**
   * `git log <revisions>`'s output (see `LogCommand.callText`): the revisions of this
   * command walked and printed with `options`.
   *
   * @example
   * ```typescript
   * // git log --oneline --boundary --source main..topic
   * await git.revList().addRevision("main..topic").setBoundary(true).setSource(true)
   *   .callLogText({ oneline: true });
   * ```
   */
  async callLogText(options: LogOutputOptions = {}): Promise<string> {
    const log = await this.prepare();
    if (!log) return "";
    // git log's configuration (grep.patternType, log.mailmap...), whatever setLogConfig says
    return log.setLogConfig(true).callText(options);
  }

  /** {@link callLogText} as bytes (messages and contents that are not UTF-8 kept as they are). */
  async callLogBytes(options: LogOutputOptions = {}): Promise<Uint8Array> {
    const log = await this.prepare();
    if (!log) return new Uint8Array(0);
    return log.setLogConfig(true).callBytes(options);
  }

  /**
   * rev-list's `--bisect`, `--bisect-all` and `--bisect-vars` output (builtin/rev-list.c):
   * find_bisection over the limited walk replaces its commits, then either show_bisect_vars
   * (the variables, after the listing under `--bisect-all`) or traverse_commit_list lists the
   * commits kept (with `--objects`, their objects after them: {@link objectListing} over the
   * commits chosen, the edges' trees left out as for the whole walk).
   */
  private async bisectText(log: LogCommand | undefined): Promise<string> {
    const prepared = this.prepared;
    const commits = this.walkCommits;
    const shallow = new Set((await this.refsStore.getShallow?.().catch(() => undefined)) ?? []);
    const comparer = new LogCommand(this._workingCopy).sharePromisorRunOf(this).setLogConfig(false);
    for (const path of prepared?.paths ?? []) comparer.addPath(path);
    const graph = new BisectGraph({
      header: async (id) => {
        const commit = await commits.load(id).catch(() => undefined);
        if (!commit) return undefined;
        const parents = shallow.has(id) ? [] : commit.parents;
        return { tree: commit.tree, parents, date: commit.committer.timestamp };
      },
      differs: (from, to) => comparer.pathsDiffer(from, to),
    });
    const walked =
      log !== undefined && prepared
        ? await graph.walk(prepared.pending, {
            paths: prepared.paths,
            firstParent: this.firstParent,
          })
        : [];
    const found = findBisection(
      walked,
      (this.firstParent ? FIND_BISECTION_FIRST_PARENT_ONLY : 0) |
        (this.bisectAll ? FIND_BISECTION_ALL : 0),
    );
    const best = found.list[0];
    // show_bisect_vars: nothing at all without a commit to test (it returns 1)
    if (this.bisect === "vars" && !best) {
      this.exitStatus = 1;
      return "";
    }
    let out = "";
    if (this.bisect !== "vars" || this.bisectAll) {
      // traverse_commit_list over what find_bisection kept; --bisect-all's show_decorations
      // prints the refs' decorations (loaded once asked), then the `dist=<n>` one
      const refs = this.bisectAll && log ? await log.allRefDecorations() : undefined;
      for (const node of found.list) {
        let line = node.id;
        if (this.bisectAll) {
          const distance = found.distances?.get(node);
          const decorations: RefDecorations = {
            get: (id) => {
              const list = [...(refs?.get(id) ?? [])];
              if (distance !== undefined) list.push({ type: "none", name: `dist=${distance}` });
              return list.length > 0 ? list : undefined;
            },
            ...(refs?.headBranch !== undefined ? { headBranch: refs.headBranch } : {}),
          };
          line += formatRefDecorations(decorations, node.id, {});
        }
        out += `${line}\n`;
      }
      if (this.objects && found.list.length > 0) {
        const { objects } = await this.objectListing(found.list.map((n) => n.id));
        for (const { id, name } of objects) out += `${id} ${objectLine(name)}\n`;
      }
      if (this.bisect !== "vars") return out;
      out += "------\n";
    }
    if (!best) return out;
    const { reaches, all } = found;
    const cnt = Math.max(all - reaches, reaches);
    return (
      out +
      [
        `bisect_rev='${best.id}'`,
        `bisect_nr=${cnt - 1}`,
        `bisect_good=${all - reaches - 1}`,
        `bisect_bad=${reaches - 1}`,
        `bisect_all=${all}`,
        `bisect_steps=${estimateBisectSteps(all)}`,
        "",
      ].join("\n")
    );
  }

  /**
   * fast-export.c's rewrite_commit over the walk {@link call} made (see
   * `LogCommand.rewriteCommit`): `id` itself before a walk.
   */
  rewriteCommit(id: ObjectId): ObjectId | null {
    return this.log ? this.log.rewriteCommit(id) : id;
  }

  /** The log walking the revisions; undefined when they name nothing to walk. */
  private async prepare(defaultHead = true): Promise<LogCommand | undefined> {
    this.checkCallable();
    this.setCallable(false);
    const log = new LogCommand(this._workingCopy).sharePromisorRunOf(this);
    this.log = log;
    if (this.useReplaceRefsOverride !== undefined)
      log.setUseReplaceRefs(this.useReplaceRefsOverride);
    log.setLogConfig(this.logConfig);
    for (const configure of this.configure) configure(log);
    // --ancestry-path=<commit>: setup_revisions reads it before the revisions; an annotated
    // tag's mark reaches its commit only through a revision naming the tag
    const ancestryTags = new Set<ObjectId>();
    for (const name of this.ancestryPaths) {
      const resolver = this.revisionResolver();
      const id = await resolver.resolve(name, { hint: "committish" }).catch(() => undefined);
      const commit = id !== undefined ? await resolver.commitReference(id) : undefined;
      if (id === undefined || commit === undefined) {
        throw new GitApiError(`could not get commit for --ancestry-path argument ${name}`);
      }
      log.addAncestryPath(id);
      if (commit !== id) ancestryTags.add(id);
    }
    // `--not` alone names no revision: git log falls back to HEAD (revs->def) as with none,
    // as it does after `--exclude=` alone or a `--stdin` that read nothing
    const named = (args: string[]) => args.some((arg) => arg !== "--not" && arg !== "--");
    if (this.revisions.length > 0 || named(this.mixed)) {
      const { entries, paths, inputGiven, warnings } = await this.resolve();
      this.warnings = [...warnings];
      this.resolvedEntries = entries;
      for (const path of paths) log.addPath(path);
      if (this.walkReflogs) {
        // add_pending_object_with_path: a commit named is a reflog to walk, an excluded one
        // dies; other objects are pending, which a reflog walk never reads
        let named = false;
        for (const entry of entries) {
          const name = entry.name ?? entry.id;
          const peeled = await this.revisionResolver().peelTags(entry.id);
          if (peeled.type !== "commit" || peeled.id !== entry.id) continue;
          if (entry.exclude) throw new GitApiError(`cannot walk reflogs for ${name}`);
          log.addReflogWalk(name);
          named = true;
        }
        // no revision: HEAD's reflog (revs->def); revisions naming no reflog walk nothing
        if (!named && entries.length === 0 && !inputGiven) log.setWalkReflogs(true);
        else if (!named) return undefined;
        return log;
      }
      const revised = entries.length > 0 || !!inputGiven;
      const resolver = this.revisionResolver();
      let included = 0;
      const pending: BisectPending[] = [];
      this.prepared = { pending, paths: [...this.ownPaths, ...paths] };
      for (const entry of entries) {
        // the walk takes commits: tags are peeled, other objects are not walked
        const peeled = await resolver.peelTags(entry.id);
        if (peeled.type !== "commit") continue;
        pending.push({ id: peeled.id, exclude: entry.exclude });
        if (ancestryTags.has(entry.id)) log.addAncestryPath(peeled.id);
        const side = entry.left ? { left: true } : {};
        if (entry.exclude) log.not(peeled.id, entry.name ?? entry.id, side);
        else {
          log.add(peeled.id, entry.name ?? entry.id, side);
          included++;
        }
      }
      if (included === 0 && (revised || !defaultHead)) return undefined;
    } else if (!defaultHead) return undefined;
    else if (this.walkReflogs) log.setWalkReflogs(true);
    return log;
  }
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

async function* empty(): AsyncIterable<LogResult> {}

/** show_object_with_name's name: cut at its first newline. */
function objectLine(name: string): string {
  const nl = name.indexOf("\n");
  return nl < 0 ? name : name.slice(0, nl);
}
