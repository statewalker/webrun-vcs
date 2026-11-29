/**
 * `git fast-export` (builtin/fast-export.c): the history the revision arguments name as a
 * fast-import stream, written to stdout as git writes it.
 *
 * @example
 * ```typescript
 * // git fast-export --all > stream
 * const { stdout, exitCode } = await git.fastExport().addArgument("--all").callOutput();
 * // git fast-export --signed-tags=strip --export-marks=marks main~2..main
 * await git
 *   .fastExport()
 *   .setSignedTags("strip")
 *   .setExportMarks("marks")
 *   .setMarksFiles(files)
 *   .addArgument("main~2..main")
 *   .setStdout((chunk) => out.push(chunk))
 *   .call();
 * ```
 */

import type { ObjectId, TreeEntry } from "@statewalker/vcs-core";
import { decodeGitPath, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { DEFAULT_RENAME_LIMIT } from "../../rename/index.js";
import { ChangeType, type DiffEntry } from "../../results/diff-entry.js";
import { quoteCStyleBody } from "../../results/quote-path.js";
import { DiffCommand } from "../diff-command.js";
import { approxidateCareful } from "../git-date.js";
import type { LogOrder, LogResult } from "../log-command.js";
import { configValue } from "../merge-config.js";
import {
  ALL_ENTRIES_INTERESTING,
  ALL_ENTRIES_NOT_INTERESTING,
  ENTRY_NOT_INTERESTING,
  parsePathspecItem,
  type TreePathspec,
  treeEntryInteresting,
  treePathspec,
} from "../pathspec.js";
import { PlumbingCommand, PlumbingError } from "../plumbing-command.js";
import { CommitFilters } from "../rev-filter/index.js";
import { RevListCommand } from "../rev-list-command.js";
import {
  type FastMarksFiles,
  latin1,
  latin1Bytes,
  readObjectBytes,
  type SignMode,
  signatureFormatOf,
  signatureStartOf,
  writableSink,
} from "./fast-stream-support.js";

/** `--tag-of-filtered-object=<mode>` */
export type TagOfFilteredMode = "abort" | "drop" | "rewrite";
/** `--reencode=<mode>` */
export type ReencodeMode = "yes" | "no" | "abort";

const TREE_MODE = 0o040000;
const GITLINK_MODE = 0o160000;
const NULL_SHA1 = "0".repeat(40);

/** One changed path of a commit's diff against its parent (diff_filepair). */
interface FilePair {
  /** `=`: an unchanged path `-C -C` lists (find_copies_harder), a copy source only */
  status: "A" | "D" | "M" | "T" | "R" | "C" | "=";
  path: string;
  mode: number;
  id: ObjectId | undefined;
  /** The old side's path (a rename's or copy's source), mode and id */
  oldPath?: string;
  oldMode?: number;
  oldId?: ObjectId;
}

/**
 * git's `decoration` hash table of marks (object.c's `add_decoration`): export-marks lists
 * its commits in the table's slot order, which this keeps.
 */
class MarkDecoration {
  private slots: ({ id: ObjectId; mark: number; commit: boolean } | undefined)[] = [];
  private count = 0;

  insert(id: ObjectId, mark: number, commit: boolean): void {
    if ((this.count + 1) * 3 >= this.slots.length * 2) this.grow();
    this.place({ id, mark, commit });
    this.count++;
  }

  private place(entry: { id: ObjectId; mark: number; commit: boolean }): void {
    const size = this.slots.length;
    let j = hashObj(entry.id) % size;
    for (;;) {
      const at = this.slots[j];
      if (!at) break;
      if (at.id === entry.id) {
        at.mark = entry.mark;
        return;
      }
      if (++j >= size) j = 0;
    }
    this.slots[j] = entry;
  }

  private grow(): void {
    const old = this.slots;
    const size = Math.floor(((old.length + 1000) * 3) / 2);
    this.slots = new Array(size).fill(undefined);
    for (const e of old) if (e) this.place(e);
  }

  /** The commits' marks in slot order (export_marks). */
  commits(): { id: ObjectId; mark: number }[] {
    return this.slots.filter((s) => s?.commit) as { id: ObjectId; mark: number }[];
  }
}

/** object.c's hash_obj: the id's first four bytes as a little-endian unsigned int */
function hashObj(id: ObjectId): number {
  const b = (i: number) => Number.parseInt(id.slice(i * 2, i * 2 + 2), 16);
  return (b(0) | (b(1) << 8) | (b(2) << 16) | (b(3) << 24)) >>> 0;
}

/** A fetch refspec as fast-export applies it (`--refspec`): `src:dst`, with one `*` each. */
interface ExportRefspec {
  src: string;
  dst: string;
}

function parseRefspec(spec: string): ExportRefspec {
  const text = spec.startsWith("+") ? spec.slice(1) : spec;
  const colon = text.indexOf(":");
  return colon < 0
    ? { src: text, dst: "" }
    : { src: text.slice(0, colon), dst: text.slice(colon + 1) };
}

/** refspec.c's query_refspecs for one name: the first refspec mapping it, else undefined. */
function applyRefspecs(specs: readonly ExportRefspec[], name: string): string | undefined {
  for (const { src, dst } of specs) {
    if (!src) continue;
    const star = src.indexOf("*");
    if (star < 0) {
      if (src === name) return dst;
      continue;
    }
    const prefix = src.slice(0, star);
    const suffix = src.slice(star + 1);
    if (
      name.length >= prefix.length + suffix.length &&
      name.startsWith(prefix) &&
      name.endsWith(suffix)
    ) {
      const matched = name.slice(prefix.length, name.length - suffix.length);
      return dst.replace("*", matched);
    }
  }
  return undefined;
}

/**
 * Writes the history the revisions name as a fast-import stream (`git fast-export`).
 *
 * Commits come in git's order (a reversed topological walk, `--topo-order`), each with the
 * blobs its diff against its first parent adds before it (all of its tree for a root commit,
 * a commit whose first parent is not exported, or `--full-tree`), and is named by the ref it
 * was reached from (git's `revision_sources`); refs naming exported commits from another
 * name get `reset` lines, annotated tags `tag` commands, at the end. Marks are numbered as
 * git numbers them, so the stream is git's byte for byte.
 *
 * Paths after the revisions (`-- <path>...`, or {@link addPath}) limit the export as git's
 * walk does: only commits changing them are written, with their parents rewritten past the
 * others and their `M`/`D` lines limited to the paths; refs and tags of commits left out move
 * to the nearest exported ancestor (git's `rewrite_commit`), or are reset to the null id when
 * none is left. With `--import-marks`, paths imply `--full-tree`, as in git.
 *
 * `-M`, `-C` and `-C -C` ({@link setFindRenames}, {@link setFindCopies}) run diffcore's
 * rename and copy detection over each commit's diff and write `R`/`C` lines as git does: a
 * copy or rename whose source was already changed in the commit is written as the new
 * file's `M` line, one that changes its content also gets one.
 *
 * `--anonymize` ({@link setAnonymize}) replaces paths (each component), ref names (after
 * `refs/heads/`, `refs/tags/`, `refs/remotes/` or `refs/`), idents, commit and tag messages,
 * blob contents and gitlink ids by git's counted tokens (`path0`, `ref1`, `User 2
 * <user2@example.com>`, `subject 3`, `tag message 4`, `anonymous blob 5`), each kind
 * numbered in the order git meets it, so the stream is git's byte for byte;
 * `--anonymize-map` ({@link addAnonymizeMap}) keeps or maps given tokens.
 *
 * Version differences (`setCompatibility`): 2.43 finds a tag's signature only as a PGP
 * signature after a newline and words several messages with a capital letter; 2.5x knows
 * every signature format and `--signed-commits`.
 */
export class FastExportCommand extends PlumbingCommand {
  private readonly revisions: string[] = [];
  private readonly paths: string[] = [];
  /** diff_options' `detect_rename`: the last of `-M`/`-C` wins, as git parses them. */
  private detectRename?: "rename" | "copy";
  /** diff_options' `rename_score`, as the last `-M`/`-C` gave it (`true`: the default). */
  private renameScore: true | string = true;
  private anonymize = false;
  /** `--anonymize-map` tokens (anonymized_seeds) */
  private readonly anonymizeSeeds = new Map<string, string>();
  private anonymizeMapError?: string;
  private anonymizer?: Anonymizer;
  private findCopiesHarder = false;
  private progressEvery = 0;
  private signedTags: SignMode = "abort";
  private signedCommits: SignMode = "strip";
  private tagOfFiltered: TagOfFilteredMode = "abort";
  private reencode: ReencodeMode = "abort";
  private exportMarksPath?: string;
  private importMarksPath?: string;
  private importMarksIfExistsPath?: string;
  private marksFiles?: FastMarksFiles;
  private fakeMissingTagger = false;
  private fullTree = false;
  private useDoneFeature = false;
  private noData = false;
  private readonly refspecs: ExportRefspec[] = [];
  private referenceExcluded = false;
  private showOriginalIds = false;
  private markTags = false;
  private compatibility: "2.43" | "2.56" = "2.56";

  // the run's state
  private lastIdnum = 0;
  private readonly marks = new Map<ObjectId, number>();
  private readonly decoration = new MarkDecoration();
  /** Blobs and commits already written or imported (git's SHOWN) */
  private readonly shown = new Set<ObjectId>();
  private progressCounter = 0;
  private quotePathFully = true;
  /** The paths limiting the export, as tree-diff matches them */
  private pathspec?: TreePathspec;
  /** fast-export.c's rewrite_commit over the walk (the commit itself before it) */
  private rewrite: (id: ObjectId) => ObjectId | null = (id) => id;

  private outputStream?: WritableStream<Uint8Array>;

  /** Where the stream goes, as a Web Stream (in place of `setStdout`); not closed here. */
  setOutput(stream: WritableStream<Uint8Array>): this {
    this.checkCallable();
    this.outputStream = stream;
    return this;
  }

  override async call() {
    if (!this.outputStream) return super.call();
    const { sink, release } = writableSink(this.outputStream);
    this.setStdout(sink);
    try {
      return await super.call();
    } finally {
      release();
    }
  }

  /**
   * An argument as git's `setup_revisions` reads it: a revision (`main`, `^v1`, `a..b`,
   * `--all`, ...), `--`, or a path. As in git, the first `--` is fast-export's own (its
   * option parser drops it), so paths after it must exist in the worktree (or look like a
   * pathspec) as any argument that names no revision; only a second `--` takes them as given.
   */
  addArgument(arg: string): this {
    this.checkCallable();
    this.revisions.push(arg);
    return this;
  }

  /**
   * `-M[<n>]` / `--find-renames[=<n>]`: renames written as `R` lines (`true` for the default
   * 50% threshold, else git's `90%`, `9`, `.9`).
   */
  setFindRenames(value: boolean | string = true): this {
    this.checkCallable();
    if (value === false) {
      this.detectRename = undefined;
      return this;
    }
    // diff_opt_find_renames: the score is reset, the mode is renames whatever came before
    this.renameScore = value;
    this.detectRename = "rename";
    return this;
  }

  /**
   * `-C[<n>]` / `--find-copies[=<n>]`: renames and copies written as `R`/`C` lines; given
   * twice, as git's `-C -C`, unchanged paths are copy sources too ({@link setFindCopiesHarder}).
   */
  setFindCopies(value: boolean | string = true): this {
    this.checkCallable();
    if (value === false) {
      this.detectRename = undefined;
      return this;
    }
    // diff_opt_find_copies: a second -C while copies are on finds them harder
    this.renameScore = value;
    if (this.detectRename === "copy") this.findCopiesHarder = true;
    else this.detectRename = "copy";
    return this;
  }

  /** `--find-copies-harder`: every path of the parent is a copy source. */
  setFindCopiesHarder(harder: boolean): this {
    this.checkCallable();
    this.findCopiesHarder = harder;
    return this;
  }

  /** `--anonymize`: paths, refs, idents, messages and contents replaced by git's tokens. */
  setAnonymize(anonymize: boolean): this {
    this.checkCallable();
    this.anonymize = anonymize;
    return this;
  }

  /**
   * `--anonymize-map=<from>[:<to>]`: the path or ref component (or ident, message...) `from`
   * is written as `to` (as itself without one); a later mapping of `from` wins. An empty
   * token is git's option error (exit 129); without {@link setAnonymize} the run dies.
   */
  addAnonymizeMap(token: string): this {
    this.checkCallable();
    const delim = token.indexOf(":");
    const key = delim < 0 ? token : token.slice(0, delim);
    const value = delim < 0 ? token : token.slice(delim + 1);
    if (!key || !value) this.anonymizeMapError ??= "error: --anonymize-map token cannot be empty";
    else this.anonymizeSeeds.set(bin(key), bin(value));
    return this;
  }

  /** A pathspec element limiting the export, taken as given (git's `-- -- <path>`). */
  addPath(path: string): this {
    this.checkCallable();
    this.paths.push(path);
    return this;
  }

  /**
   * What the command's standard input holds, read by a `--stdin` argument as git's
   * setup_revisions reads it (revisions, `--not`, `--` then paths; see
   * `RevListCommand.addStdin`). Without it `--stdin` reads nothing.
   *
   * @example
   * ```typescript
   * // printf 'main\n^v1\n' | git fast-export --stdin
   * await git.fastExport().addArgument("--stdin").setStdin("main\n^v1\n").callOutput();
   * ```
   */
  setStdin(input: string | Uint8Array): this {
    this.checkCallable();
    this.stdin = input;
    return this;
  }

  private stdin?: string | Uint8Array;
  /** A `--remove-empty` among the arguments (refused with paths) */
  private removeEmpty?: string;

  /** `--progress=<n>`: a `progress <n> objects` line after every n objects. */
  setProgressEvery(every: number): this {
    this.checkCallable();
    this.progressEvery = every;
    return this;
  }

  /** `--signed-tags=<mode>` (default `abort`). */
  setSignedTags(mode: SignMode): this {
    this.checkCallable();
    this.signedTags = mode;
    return this;
  }

  /** `--signed-commits=<mode>` (git 2.50+, default `strip`). */
  setSignedCommits(mode: SignMode): this {
    this.checkCallable();
    this.signedCommits = mode;
    return this;
  }

  /** `--tag-of-filtered-object=<mode>` (default `abort`). */
  setTagOfFilteredObject(mode: TagOfFilteredMode): this {
    this.checkCallable();
    this.tagOfFiltered = mode;
    return this;
  }

  /** `--reencode=<mode>` (default `abort`). */
  setReencode(mode: ReencodeMode): this {
    this.checkCallable();
    this.reencode = mode;
    return this;
  }

  /** Where marks files are read and written ({@link setImportMarks}, {@link setExportMarks}). */
  setMarksFiles(files: FastMarksFiles): this {
    this.checkCallable();
    this.marksFiles = files;
    return this;
  }

  /** `--export-marks=<file>`: written only when the run marked something new. */
  setExportMarks(path: string | undefined): this {
    this.checkCallable();
    this.exportMarksPath = path;
    return this;
  }

  /** `--import-marks=<file>` (or `--import-marks-if-exists=<file>` with `ifExists`). */
  setImportMarks(path: string | undefined, options: { ifExists?: boolean } = {}): this {
    this.checkCallable();
    if (options.ifExists) this.importMarksIfExistsPath = path;
    else this.importMarksPath = path;
    return this;
  }

  /** `--fake-missing-tagger` */
  setFakeMissingTagger(fake: boolean): this {
    this.checkCallable();
    this.fakeMissingTagger = fake;
    return this;
  }

  /** `--full-tree`: every commit lists its whole tree after a `deleteall`. */
  setFullTree(full: boolean): this {
    this.checkCallable();
    this.fullTree = full;
    return this;
  }

  /** `--use-done-feature` */
  setUseDoneFeature(use: boolean): this {
    this.checkCallable();
    this.useDoneFeature = use;
    return this;
  }

  /** `--no-data`: blobs are named by id, never written. */
  setNoData(noData: boolean): this {
    this.checkCallable();
    this.noData = noData;
    return this;
  }

  /** `--refspec=<refspec>`: exported ref names are mapped (an empty source deletes). */
  addRefspec(refspec: string): this {
    this.checkCallable();
    this.refspecs.push(parseRefspec(refspec));
    return this;
  }

  /** `--reference-excluded-parents` */
  setReferenceExcludedParents(reference: boolean): this {
    this.checkCallable();
    this.referenceExcluded = reference;
    return this;
  }

  /** `--show-original-ids` */
  setShowOriginalIds(show: boolean): this {
    this.checkCallable();
    this.showOriginalIds = show;
    return this;
  }

  /** `--mark-tags` */
  setMarkTags(mark: boolean): this {
    this.checkCallable();
    this.markTags = mark;
    return this;
  }

  /** The git version whose output is followed (default 2.56). */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = version;
    return this;
  }

  private die(message: string, message243 = message): never {
    throw new PlumbingError(`fatal: ${this.compatibility === "2.43" ? message243 : message}`);
  }

  private async out(text: string | Uint8Array): Promise<void> {
    await this.write(typeof text === "string" ? latin1Bytes(text) : text);
  }

  private async showProgress(): Promise<void> {
    if (this.progressEvery && !(++this.progressCounter % this.progressEvery)) {
      await this.out(`progress ${this.progressCounter} objects\n`);
    }
  }

  private markNext(id: ObjectId, commit: boolean): number {
    const mark = ++this.lastIdnum;
    this.marks.set(id, mark);
    this.decoration.insert(id, mark, commit);
    return mark;
  }

  private get objects() {
    const objects = this.workingCopy.history?.objects;
    if (!objects) throw new Error("fast-export needs the object store (history.objects)");
    return objects;
  }

  protected async run(): Promise<number> {
    if (this.anonymizeMapError) throw new PlumbingError(this.anonymizeMapError, 129);
    this.walkOptions(this.setupArguments());
    if (this.anonymizeSeeds.size > 0 && !this.anonymize) {
      this.die("the option '--anonymize-map' requires '--anonymize'");
    }
    if (this.anonymize) this.anonymizer = new Anonymizer(this.anonymizeSeeds, this.objectFormat);
    const quote = configValue(this.workingCopy, "core.quotePath");
    this.quotePathFully = quote === undefined ? true : !/^(false|no|off|0)$/i.test(quote);

    if (this.useDoneFeature) await this.out("feature done\n");
    if (this.importMarksPath !== undefined && this.importMarksIfExistsPath !== undefined) {
      this.die("options '--import-marks' and '--import-marks-if-exists' cannot be used together");
    }
    if (this.importMarksPath !== undefined) await this.importMarks(this.importMarksPath, false);
    else if (this.importMarksIfExistsPath !== undefined) {
      await this.importMarks(this.importMarksIfExistsPath, true);
    }
    const lastImportId = this.lastIdnum;

    // the command line's entries (rev_cmdline_info), objects as named
    const parsed = await this.revList().setCommittish(false).resolve();
    const paths = [...this.paths, ...parsed.paths];
    // remove_empty_trees prunes only a pathspec-limited history
    if (paths.length > 0 && this.removeEmpty !== undefined) this.notSupported(this.removeEmpty);
    if (paths.length > 0) {
      const items = paths.map((p) => parsePathspecItem(p));
      // parse_pathspec: only exclusions match everything else
      if (items.every((i) => i.exclude)) items.push(parsePathspecItem("."));
      this.pathspec = treePathspec(items);
    }
    // git: `if (import_filename && revs.prune_data.nr) full_tree = 1;`
    if (this.importMarksPath !== undefined && paths.length > 0) this.fullTree = true;
    const extraRefs = new Map<string, ObjectId>();
    const tagRefs: { name: string; tag: ObjectId }[] = [];
    /** revision_sources set before the walk (get_tags_and_duplicates) */
    const preset = new Map<ObjectId, string>();
    /** The first positive entry's commit per name, for the walk's sources */
    const tipOfName = new Map<string, ObjectId>();
    const resolver = this.revisionResolver();
    for (const e of parsed.entries) {
      if (e.exclude || e.name === undefined) continue;
      let full: string;
      const found = await resolver.dwimRef(e.name).catch(() => []);
      const peeledForName = await this.peelToNonTag(e.id);
      if (peeledForName.type === "commit" && !tipOfName.has(e.name)) {
        tipOfName.set(e.name, peeledForName.id);
      }
      if (found.length !== 1) continue;
      full = (found[0] as { ref: string }).ref;
      if (this.refspecs.length > 0) full = applyRefspecs(this.refspecs, full) ?? full;

      const type = await this.typeOf(e.id);
      let target: { id: ObjectId; type: string } | undefined;
      if (type === "commit") target = { id: e.id, type };
      else if (type === "tag") {
        let id = e.id;
        let t: string | undefined = "tag";
        while (t === "tag") {
          tagRefs.push({ name: full, tag: id });
          id = await this.taggedOf(id);
          t = await this.typeOf(id);
        }
        if (t === undefined) {
          this.die(`tag ${e.name} points nowhere?`, `Tag ${e.name} points nowhere?`);
        }
        target = { id, type: t };
      }
      if (!target) {
        this.warn(
          this.compatibility === "2.43"
            ? `warning: ${e.name}: Unexpected object of type ${type}, skipping.`
            : `warning: ${e.name}: unexpected object of type ${type}, skipping.`,
        );
        continue;
      }
      if (target.type === "blob") {
        await this.exportBlob(target.id);
        continue;
      }
      if (target.type !== "commit") {
        this.warn(
          this.compatibility === "2.43"
            ? `warning: Tag points to object of unexpected type ${target.type}, skipping.`
            : `warning: tag points to object of unexpected type ${target.type}, skipping.`,
        );
        continue;
      }
      if (type !== "tag" && !extraRefs.has(full)) extraRefs.set(full, target.id);
      if (!preset.has(target.id)) preset.set(target.id, full);
    }

    // the walk: git's --topo-order, reversed, with each commit's source
    const walk = this.revList().setReverse(true).setSource(true).setParents(true);
    // no revision named: nothing walked (fast-export sets no default revision)
    const commits = parsed.entries.some((e) => !e.exclude)
      ? await walk.call()
      : ([] as LogResult[]);
    for await (const commit of commits) {
      if (this.shown.has(commit.id)) continue;
      let name = preset.get(commit.id);
      if (name === undefined) {
        const source = commit.source ?? "";
        const tip = tipOfName.get(source);
        name = (tip !== undefined ? preset.get(tip) : undefined) ?? source;
      }
      extraRefs.delete(name);
      await this.handleCommit(commit.id, name, commit.parents);
    }
    this.rewrite = (id) => walk.rewriteCommit(id);

    const sortedExtras = [...extraRefs.entries()].sort(([a], [b]) => compareBytes(a, b));
    for (let i = sortedExtras.length - 1; i >= 0; i--) {
      const [realName, tip] = sortedExtras[i] as [string, ObjectId];
      const name = this.anonymizer ? this.anonymizer.refname(realName) : realName;
      // refs pointing to commits seen, or to their nearest exported ancestor
      const id = this.rewrite(tip);
      if (id === null) {
        await this.out(`reset ${bin(name)}\nfrom ${NULL_SHA1}\n\n`);
        continue;
      }
      const mark = this.marks.get(id);
      if (!mark) {
        await this.out(`reset ${bin(name)}\nfrom ${this.referenceExcluded ? id : NULL_SHA1}\n\n`);
        continue;
      }
      await this.out(`reset ${bin(name)}\nfrom :${mark}\n\n`);
      await this.showProgress();
    }
    for (let i = tagRefs.length - 1; i >= 0; i--) {
      const { name, tag } = tagRefs[i] as { name: string; tag: ObjectId };
      await this.handleTag(name, tag);
    }
    for (const { src, dst } of this.refspecs) {
      if (!src) await this.out(`reset ${bin(dst)}\nfrom ${NULL_SHA1}\n\n`);
    }

    if (this.exportMarksPath !== undefined && lastImportId !== this.lastIdnum) {
      const text = this.decoration
        .commits()
        .map(({ id, mark }) => `:${mark} ${id}\n`)
        .join("");
      await this.marksFilesOrDie().write(this.exportMarksPath, latin1Bytes(text));
    }
    if (this.useDoneFeature) await this.out("done\n");
    return 0;
  }

  private revList(): RevListCommand {
    const cmd = new RevListCommand(this.workingCopy);
    const args = this.setupArguments();
    const options = this.walkOptions(args);
    if (this.paths.length > 0 && !args.includes("--")) args.push("--");
    // cmd_fast_export sets topo_order before setup_revisions; --date-order changes the sort
    let order: LogOrder = "topo";
    args.forEach((a, i) => {
      const apply = options.get(i);
      if (apply) order = apply(cmd) ?? order;
      else cmd.addArgument(a);
    });
    for (const p of this.paths) cmd.addArgument(p);
    return cmd.setOrder(order);
  }

  /**
   * The arguments setup_revisions gets: fast-export's parse_options stops at the first `--`,
   * which it drops (what follows is read as more arguments: paths must then exist, unless a
   * second `--` comes), or at `--end-of-options`, which git 2.44+ keeps for setup_revisions
   * (`PARSE_OPT_KEEP_UNKNOWN_OPT`) and 2.43 drops; a `--` after it reaches setup_revisions.
   */
  private setupArguments(): string[] {
    const args = [...this.revisions];
    const stop = args.findIndex((a) => a === "--" || a === "--end-of-options");
    if (stop >= 0 && (args[stop] === "--" || this.compatibility === "2.43")) args.splice(stop, 1);
    return args;
  }

  /** setup_revisions left an option in argv: fast-export prints its usage (exit 129). */
  private usage(): never {
    throw new PlumbingError(
      this.compatibility === "2.43"
        ? "usage: git fast-export [<rev-list-opts>]"
        : "usage: git fast-export [<options>] [<revision-range>] [[--] <path>...]",
      129,
    );
  }

  /**
   * The walk options setup_revisions reads among fast-export's arguments, before its own `--`
   * and `--end-of-options`: by position, how each changes the walk (a sort order returned).
   * Ref options (`--all`, `--glob <pattern>`...) stay revisions. An option setup_revisions
   * takes that the walk cannot apply yet (`--reflog`, `--no-walk`, `--remove-empty` with
   * paths, diff options...) is refused as not supported; any other option is one
   * setup_revisions leaves in argv: fast-export's usage.
   * `--reverse` changes nothing: the walk is reversed after setup_revisions (`revs.reverse = 1`).
   */
  private walkOptions(
    args: readonly string[],
  ): Map<number, (cmd: RevListCommand) => LogOrder | undefined> {
    const options = new Map<number, (cmd: RevListCommand) => LogOrder | undefined>();
    const set = (i: number, f: (cmd: RevListCommand) => unknown, order?: LogOrder) =>
      options.set(i, (cmd) => {
        f(cmd);
        return order;
      });
    const count = (value: string | undefined): number => {
      if (value === undefined || !/^-?\d+$/.test(value)) this.usage();
      return Number.parseInt(value, 10);
    };
    const date = (value: string) => approxidateCareful(value).timestamp;
    /** `--min-parents`/`--max-parents` as the options left them, and the last one's place */
    const parents = { min: 0, max: -1, at: -1 };
    let noWalk: string | undefined;
    let removeEmpty: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] as string;
      if (arg === "--" || arg === "--end-of-options") break;
      if (!arg.startsWith("-") || arg === "-") continue;
      if (/^--(all|not|branches|tags|remotes)(=.*)?$|^--(glob|exclude)=/s.test(arg)) continue;
      if (arg === "--glob" || arg === "--exclude") {
        i++; // parse_long_opt: the pattern is the next argument
        continue;
      }
      switch (arg) {
        case "--first-parent":
          set(i, (cmd) => cmd.setFirstParent(true));
          continue;
        case "--reverse":
          set(i, () => undefined);
          continue;
        case "--topo-order":
          set(i, () => undefined, "topo");
          continue;
        case "--date-order":
          set(i, () => undefined, "date");
          continue;
        case "--author-date-order":
          set(i, () => undefined, "author-date");
          continue;
        case "--full-history":
          set(i, (cmd) => cmd.setFullHistory(true));
          continue;
        case "--simplify-merges":
          set(i, (cmd) => cmd.setSimplifyMerges(true));
          continue;
        case "--ancestry-path":
          set(i, (cmd) => cmd.setAncestryPath(true));
          continue;
        case "-n":
        case "--max-count": {
          const n = count(args[i + 1]);
          set(i, (cmd) => cmd.setMaxCount(n));
          options.set(i + 1, () => undefined);
          i++;
          continue;
        }
        case "--simplify-by-decoration":
          set(i, (cmd) => cmd.setSimplifyByDecoration(true));
          continue;
        case "--dense":
        case "--sparse":
          set(i, (cmd) => cmd.setDense(arg === "--dense"));
          continue;
        case "--show-pulls":
          set(i, (cmd) => cmd.setShowPulls(true));
          continue;
        case "--cherry-pick":
          set(i, (cmd) => cmd.setCherryPick(true));
          continue;
        case "--cherry-mark":
          set(i, (cmd) => cmd.setCherryMark(true));
          continue;
        case "--cherry":
          set(i, (cmd) => cmd.setCherry(true));
          continue;
        case "--left-only":
          set(i, (cmd) => cmd.setLeftOnly(true));
          continue;
        case "--right-only":
          set(i, (cmd) => cmd.setRightOnly(true));
          continue;
        case "--all-match":
          set(i, (cmd) => cmd.setAllMatch(true));
          continue;
        case "--invert-grep":
          set(i, (cmd) => cmd.setInvertGrep(true));
          continue;
        case "-i":
        case "--regexp-ignore-case":
          set(i, (cmd) => cmd.setRegexpIgnoreCase(true));
          continue;
        case "--basic-regexp":
          set(i, (cmd) => cmd.setPatternType("basic"));
          continue;
        case "-E":
        case "--extended-regexp":
          set(i, (cmd) => cmd.setPatternType("extended"));
          continue;
        case "-F":
        case "--fixed-strings":
          set(i, (cmd) => cmd.setPatternType("fixed"));
          continue;
        case "-P":
        case "--perl-regexp":
          set(i, (cmd) => cmd.setPatternType("perl"));
          continue;
        case "--stdin":
          set(i, (cmd) => cmd.addStdin(this.stdinText()));
          continue;
        case "--remove-empty":
          // remove_empty_trees: it only prunes a pathspec-limited history
          removeEmpty = arg;
          set(i, () => undefined);
          continue;
        case "--do-walk":
          noWalk = undefined;
          set(i, () => undefined);
          continue;
        case "--merges":
        case "--no-merges":
        case "--no-min-parents":
        case "--no-max-parents":
          if (arg === "--merges") parents.min = 2;
          else if (arg === "--no-merges") parents.max = 1;
          else if (arg === "--no-min-parents") parents.min = 0;
          else parents.max = -1;
          parents.at = i;
          set(i, () => undefined);
          continue;
      }
      const grep = /^--(author|committer|grep)(?:=(.*))?$/s.exec(arg);
      const parentLimit = /^--(min|max)-parents=(.*)$/s.exec(arg);
      if (grep) {
        let value = grep[2];
        if (value === undefined) {
          // parse_long_opt: the pattern is the next argument
          value = args[i + 1];
          if (value === undefined) this.usage();
          options.set(i + 1, () => undefined);
        }
        const pattern = value;
        const kind = grep[1];
        set(i, (cmd) =>
          kind === "author"
            ? cmd.addAuthor(pattern)
            : kind === "committer"
              ? cmd.addCommitter(pattern)
              : cmd.addGrep(pattern),
        );
        if (grep[2] === undefined) i++;
        continue;
      }
      if (parentLimit) {
        // revision.c's atoi
        const n = Number.parseInt(/^\s*[+-]?\d+/.exec(parentLimit[2] as string)?.[0] ?? "0", 10);
        if (parentLimit[1] === "min") parents.min = n;
        else parents.max = n;
        parents.at = i;
        set(i, () => undefined);
        continue;
      }
      if (/^--no-walk(=.*)?$/s.test(arg)) {
        noWalk = arg;
        set(i, () => undefined);
        continue;
      }
      const ancestry = /^--ancestry-path=(.*)$/s.exec(arg);
      const maxCount = /^(?:--max-count=|-n)(.*)$/s.exec(arg) ?? /^-(\d+)$/.exec(arg);
      const skip = /^--skip=(.*)$/s.exec(arg);
      const m = /^--(since|after|max-age|until|before|min-age)(?:=(.*))?$/s.exec(arg);
      if (ancestry) {
        const c = ancestry[1] as string;
        set(i, (cmd) => cmd.addAncestryPath(c));
      } else if (maxCount) {
        const n = count(maxCount[1]);
        set(i, (cmd) => cmd.setMaxCount(n));
      } else if (skip) {
        const n = count(skip[1]);
        set(i, (cmd) => cmd.setSkip(n));
      } else if (m) {
        const at = i;
        let value = m[2];
        if (value === undefined && !m[1]?.endsWith("-age")) {
          value = args[i + 1];
          options.set(i + 1, () => undefined);
          i++;
        }
        if (value === undefined) this.usage();
        const t = m[1]?.endsWith("-age") ? count(value) : date(value);
        if (m[1] === "since" || m[1] === "after" || m[1] === "max-age") {
          set(at, (cmd) => cmd.setSince(t));
        } else set(at, (cmd) => cmd.setUntil(t));
      } else if (isRevisionOption(arg)) {
        this.notSupported(arg);
      } else {
        this.usage();
      }
    }
    if (noWalk !== undefined) this.notSupported(noWalk);
    this.removeEmpty = removeEmpty;
    if (parents.at >= 0) {
      const { min, max } = parents;
      set(parents.at, (cmd) => cmd.addCommitFilter(CommitFilters.parents(min, max)));
    }
    return options;
  }

  /**
   * An option setup_revisions takes that this walk cannot apply yet: refused rather than
   * ignored (it would change what git exports).
   */
  private notSupported(arg: string): never {
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    throw new PlumbingError(
      `fatal: fast-export option '${name}' is not supported by webrun-vcs`,
      128,
    );
  }

  /** What `--stdin` reads: {@link setStdin}'s input, else nothing */
  private stdinText(): string {
    const input = this.stdin;
    if (input === undefined) return "";
    return typeof input === "string" ? input : decodeGitPath(input);
  }

  private marksFilesOrDie(): FastMarksFiles {
    if (!this.marksFiles) throw new Error("fast-export marks files need setMarksFiles");
    return this.marksFiles;
  }

  private async typeOf(id: ObjectId): Promise<string | undefined> {
    const header = await this.objects.header?.(id).catch(() => undefined);
    if (header) return header.type;
    return (await readObjectBytes(this.objects, id))?.type;
  }

  private async taggedOf(tag: ObjectId): Promise<ObjectId> {
    const raw = await readObjectBytes(this.objects, tag);
    const text = raw ? latin1(raw.bytes) : "";
    return text.startsWith("object ") ? text.slice(7, text.indexOf("\n")) : "";
  }

  private async peelToNonTag(id: ObjectId): Promise<{ id: ObjectId; type?: string }> {
    let current = id;
    let type = await this.typeOf(current);
    for (let depth = 0; type === "tag" && depth < 64; depth++) {
      current = await this.taggedOf(current);
      type = await this.typeOf(current);
    }
    return { id: current, ...(type ? { type } : {}) };
  }

  private async importMarks(path: string, ifExists: boolean): Promise<void> {
    const bytes = await this.marksFilesOrDie().read(path);
    if (bytes === undefined) {
      if (ifExists) return;
      this.die(`could not open '${path}' for reading: No such file or directory`);
    }
    const text = latin1(bytes as Uint8Array);
    let at = 0;
    while (at < text.length) {
      const nl = text.indexOf("\n", at);
      const line = nl < 0 ? text.slice(at) : text.slice(at, nl);
      at = nl < 0 ? text.length : nl + 1;
      const m = /^:(\d+) ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(line);
      if (!m || nl < 0 || m[1] === "0" || /^:0+ /.test(line)) {
        this.die(`corrupt mark line: ${line}${nl < 0 ? "" : ""}`);
      }
      const mark = Number((m as RegExpExecArray)[1]);
      const id = (m as RegExpExecArray)[2] as ObjectId;
      if (this.lastIdnum < mark) this.lastIdnum = mark;
      const type = await this.typeOf(id);
      if (type === undefined) this.die(`object not found: ${id}`);
      if (type !== "commit") continue;
      if (this.shown.has(id)) this.warn(`error: object ${id} already has a mark`);
      this.marks.set(id, mark);
      this.decoration.insert(id, mark, true);
      this.shown.add(id);
    }
  }

  private async exportBlob(id: ObjectId | undefined): Promise<void> {
    if (this.noData || id === undefined || /^0+$/.test(id)) return;
    if (this.shown.has(id)) return;
    let bytes: Uint8Array;
    if (this.anonymizer) bytes = latin1Bytes(this.anonymizer.blob());
    else {
      const raw = await readObjectBytes(this.objects, id);
      if (!raw) this.die(`could not read blob ${id}`);
      bytes = (raw as { bytes: Uint8Array }).bytes;
    }
    const mark = this.markNext(id, false);
    let header = `blob\nmark :${mark}\n`;
    if (this.showOriginalIds) header += `original-oid ${id}\n`;
    header += `data ${bytes.length}\n`;
    await this.out(header);
    await this.out(bytes);
    await this.out("\n");
    await this.showProgress();
    this.shown.add(id);
  }

  /** print_path: C-quoted when needed, else in double quotes when it holds a space. */
  private pathText(name: string): string {
    const path = this.anonymizer ? this.anonymizer.path(name) : name;
    const body = quoteCStyleBody(path, this.quotePathFully);
    if (body !== undefined) return latin1(encodeGitPath(`"${body}"`));
    const bytes = latin1(encodeGitPath(path));
    return bytes.includes(" ") ? `"${bytes}"` : bytes;
  }

  private async handleCommit(
    id: ObjectId,
    refname: string,
    walkParents?: readonly ObjectId[],
  ): Promise<void> {
    const raw = await readObjectBytes(this.objects, id);
    if (!raw) this.die(`could not read commit ${id}`);
    const buffer = latin1((raw as { bytes: Uint8Array }).bytes);
    const parents: ObjectId[] = [];
    let tree = "";
    const authorAt = buffer.indexOf("\nauthor ");
    if (authorAt < 0) this.die(`could not find author in commit ${id}`);
    const authorLine = buffer.slice(authorAt + 1, lineEnd(buffer, authorAt + 1));
    let cursor = lineEnd(buffer, authorAt + 1);
    const committerAt = buffer.indexOf("\ncommitter ", cursor);
    if (committerAt < 0) this.die(`could not find committer in commit ${id}`);
    const committerLine = buffer.slice(committerAt + 1, lineEnd(buffer, committerAt + 1));
    cursor = lineEnd(buffer, committerAt + 1);
    for (const line of buffer.slice(0, authorAt + 1).split("\n")) {
      if (line.startsWith("tree ")) tree = line.slice(5);
      else if (line.startsWith("parent ")) parents.push(line.slice(7));
    }
    // the parents as the walk has them (rewritten past the commits a pathspec leaves out)
    if (walkParents) parents.splice(0, parents.length, ...walkParents);

    // the headers after the committer: encoding, then the signatures
    let encoding: string | undefined;
    const signatures: { text: string; hash: string }[] = [];
    const messageAt = buffer.indexOf("\n\n", cursor);
    const headerEnd = messageAt < 0 ? buffer.length : messageAt;
    const headers = buffer.slice(cursor + 1, headerEnd);
    const headerLines = cursor < headerEnd ? headers.split("\n") : [];
    if (this.compatibility === "2.43") {
      const enc = headerLines.find((l) => l.startsWith("encoding "));
      if (enc !== undefined) encoding = enc.slice(9);
    } else if (headerLines[0]?.startsWith("encoding ")) {
      encoding = headerLines[0].slice(9);
    }
    if (this.compatibility !== "2.43") {
      for (const [header, hash] of [
        ["gpgsig", "sha1"],
        ["gpgsig-sha256", "sha256"],
      ] as const) {
        for (let i = 0; i < headerLines.length; i++) {
          const line = headerLines[i] as string;
          if (!line.startsWith(`${header} `)) continue;
          let value = line.slice(header.length + 1);
          while (headerLines[i + 1]?.startsWith(" ")) {
            value += `\n${(headerLines[++i] as string).slice(1)}`;
          }
          signatures.push({ text: value, hash });
        }
      }
    }
    let message = messageAt < 0 ? undefined : buffer.slice(messageAt + 2);
    if (message?.includes("\0")) {
      message = message.slice(0, message.indexOf("\0"));
    }

    // the diff against the first parent, when it is exported (or referenced)
    const first = parents[0];
    const ps = this.pathspec;
    const pairs =
      first !== undefined && (this.marks.has(first) || this.referenceExcluded) && !this.fullTree
        ? await this.diffTrees(await this.treeOf(first), tree, "", [], ps)
        : await this.diffTrees(undefined, tree, "", [], ps);
    for (const p of pairs) if (p.mode !== GITLINK_MODE) await this.exportBlob(p.id);
    const changes = await this.detectRenames(pairs);

    let author = authorLine;
    let committer = committerLine;
    if (this.anonymizer) {
      refname = this.anonymizer.refname(refname);
      committer = this.anonymizer.identLine(committer);
      author = this.anonymizer.identLine(author);
    }
    const mark = this.markNext(id, true);
    let reencoded: string | undefined;
    if (this.anonymizer) reencoded = this.anonymizer.commitMessage();
    else if (encoding !== undefined) {
      if (this.reencode === "yes") reencoded = reencodeToUtf8(message ?? "", encoding);
      else if (this.reencode === "abort") {
        this.die(
          `encountered commit-specific encoding ${encoding} in commit ${id}; use --reencode=[yes|no] to handle it`,
          `Encountered commit-specific encoding ${encoding} in commit ${id}; use --reencode=[yes|no] to handle it`,
        );
      }
    }
    let text = "";
    if (parents.length === 0) text += `reset ${bin(refname)}\n`;
    text += `commit ${bin(refname)}\nmark :${mark}\n`;
    if (this.showOriginalIds) text += `original-oid ${id}\n`;
    text += `${author}\n${committer}\n`;
    // git prints as it goes: what came before a death is on stdout
    await this.out(text);
    text = "";
    if (signatures.length > 0) {
      switch (this.signedCommits) {
        case "warn-verbatim":
        case "warn":
        case "verbatim":
        case "ignore":
          if (this.signedCommits === "warn-verbatim" || this.signedCommits === "warn") {
            this.warn(`warning: exporting ${signatures.length} signature(s) for commit ${id}`);
          }
          for (const s of signatures) {
            text += `gpgsig ${s.hash} ${signatureFormatOf(s.text)}\ndata ${utf8Length(s.text)}\n${s.text}\n`;
          }
          break;
        case "warn-strip":
          this.warn(`warning: stripping signature(s) from commit ${id}`);
          break;
        case "strip":
          break;
        default:
          this.die(`encountered signed commit ${id}; use --signed-commits=<mode> to handle it`);
      }
    }
    if (reencoded === undefined && encoding !== undefined) text += `encoding ${encoding}\n`;
    const body = reencoded ?? message ?? "";
    text += `data ${body.length}\n${body}`;
    let i = 0;
    for (const p of parents) {
      const parentMark = this.marks.get(p);
      if (!parentMark && !this.referenceExcluded) continue;
      text += i === 0 ? "from " : "merge ";
      text += parentMark ? `:${parentMark}\n` : `${this.anonymizer ? this.anonymizer.oid(p) : p}\n`;
      i++;
    }
    if (this.fullTree) text += "deleteall\n";
    text += this.fileChanges(changes);
    text += "\n";
    await this.out(text);
    await this.showProgress();
  }

  /**
   * diffcore_std's rename and copy detection over the queue (`-M`, `-C`, `-C -C`); the
   * queue itself without them. Unchanged pairs (`-C -C`) are copy sources only.
   */
  private async detectRenames(pairs: readonly FilePair[]): Promise<FilePair[]> {
    const changed = pairs.filter((p) => p.status !== "=");
    // diff_setup_done: find_copies_harder turns copy detection on, whatever -M said after it
    const detect = this.findCopiesHarder ? "copy" : this.detectRename;
    if (detect === undefined) return changed;
    const queue: DiffEntry[] = changed.map((p) => {
      if (p.status === "A") {
        return {
          changeType: ChangeType.ADD,
          newPath: p.path,
          newId: p.id,
          newMode: p.mode,
        } as DiffEntry;
      }
      if (p.status === "D") {
        return {
          changeType: ChangeType.DELETE,
          oldPath: p.path,
          oldId: p.oldId,
          oldMode: p.oldMode,
        } as DiffEntry;
      }
      return {
        changeType: ChangeType.MODIFY,
        oldPath: p.path,
        newPath: p.path,
        oldId: p.oldId,
        newId: p.id,
        oldMode: p.oldMode,
        newMode: p.mode,
      } as DiffEntry;
    });
    const sources = new Map<string, { mode: number; id: ObjectId }>();
    for (const p of pairs) {
      if (p.status === "=")
        sources.set(p.path, { mode: p.oldMode as number, id: p.oldId as ObjectId });
    }
    const diff = new DiffCommand(this.workingCopy)
      .setOptions({
        ...(detect === "rename"
          ? { findRenames: this.renameScore }
          : { findCopies: this.renameScore }),
        ...(this.findCopiesHarder ? { findCopiesHarder: true } : {}),
      })
      // fast-export reads only git_default_config: never diff.renameLimit
      .setRenameLimit(DEFAULT_RENAME_LIMIT);
    diff.setQueue(queue, {
      diffcore: true,
      ...(this.findCopiesHarder ? { copySources: async () => sources } : {}),
    });
    const entries = await diff.call();
    return entries.map((e): FilePair => {
      switch (e.changeType) {
        case ChangeType.ADD:
          return { status: "A", path: e.newPath as string, mode: e.newMode as number, id: e.newId };
        case ChangeType.DELETE:
          return {
            status: "D",
            path: e.oldPath as string,
            mode: e.oldMode as number,
            id: undefined,
          };
        case ChangeType.RENAME:
        case ChangeType.COPY:
          return {
            status: e.changeType === ChangeType.RENAME ? "R" : "C",
            path: e.newPath as string,
            mode: e.newMode as number,
            id: e.newId,
            oldPath: e.oldPath as string,
            oldMode: e.oldMode as number,
            oldId: e.oldId as ObjectId,
          };
        default:
          return { status: "M", path: e.newPath as string, mode: e.newMode as number, id: e.newId };
      }
    });
  }

  /** show_filemodify: the changes sorted depth first, files below a directory before it. */
  private fileChanges(pairs: readonly FilePair[]): string {
    // depth_first: by the old side's path, a rename after the other entries of its path
    const sorted = [...pairs].sort(
      (a, b) =>
        depthFirst(a.oldPath ?? a.path, b.oldPath ?? b.path) ||
        Number(a.status === "R") - Number(b.status === "R"),
    );
    /** The paths written so far (git's `changed`) */
    const changed = new Set<string>();
    let text = "";
    for (const p of sorted) {
      if (p.status === "D") {
        text += `D ${this.pathText(p.path)}\n`;
        changed.add(p.path);
        continue;
      }
      if (p.status === "R" || p.status === "C") {
        // declared only when its source was not changed already
        if (!changed.has(p.oldPath as string)) {
          text += `${p.status} ${this.pathText(p.oldPath as string)} ${this.pathText(p.path)}\n`;
          changed.add(p.path);
          if (p.oldId === p.id && p.oldMode === p.mode) continue;
        }
      }
      changed.add(p.path);
      const mode = p.mode.toString(8).padStart(6, "0");
      // links name objects of another repository: their id as it is (anonymized)
      let ref: string | undefined;
      if (this.noData || p.mode === GITLINK_MODE) {
        ref = this.anonymizer ? this.anonymizer.oid(p.id as string) : p.id;
      } else ref = `:${this.marks.get(p.id as string) ?? 0}`;
      text += `M ${mode} ${ref} ${this.pathText(p.path)}\n`;
    }
    return text;
  }

  private async treeOf(commit: ObjectId): Promise<ObjectId> {
    const raw = await readObjectBytes(this.objects, commit);
    const text = raw ? latin1(raw.bytes.subarray(0, 100)) : "";
    return text.startsWith("tree ") ? text.slice(5, text.indexOf("\n")) : "";
  }

  /**
   * The entries of `tree` under `prefix` the pathspec takes (tree-diff.c's skip_uninteresting),
   * with whether everything below each is taken (no more matching needed there).
   */
  private async interestingEntries(
    tree: ObjectId | undefined,
    prefix: string,
    ps: TreePathspec | undefined,
  ): Promise<{ entry: TreeEntry; all: boolean }[]> {
    const entries = tree ? await this.treeEntries(tree) : [];
    if (!ps) return entries.map((entry) => ({ entry, all: true }));
    const base = encodeGitPath(prefix);
    const out: { entry: TreeEntry; all: boolean }[] = [];
    for (const entry of entries) {
      const name = encodeGitPath(entry.name);
      const r = treeEntryInteresting(ps, name, 0, name.length, entry.mode, base);
      if (r === ALL_ENTRIES_NOT_INTERESTING) break;
      if (r <= ENTRY_NOT_INTERESTING) continue;
      out.push({ entry, all: r === ALL_ENTRIES_INTERESTING });
    }
    return out;
  }

  /** diff_tree_oid with `recursive`, in tree-diff order (no rename detection). */
  private async diffTrees(
    a: ObjectId | undefined,
    b: ObjectId,
    prefix = "",
    out: FilePair[] = [],
    ps?: TreePathspec,
  ): Promise<FilePair[]> {
    if (ps) {
      const left = await this.interestingEntries(a, prefix, ps);
      const right = await this.interestingEntries(b, prefix, ps);
      const key = ({ entry: e }: { entry: TreeEntry }) => (isTree(e.mode) ? `${e.name}/` : e.name);
      let i = 0;
      let j = 0;
      while (i < left.length || j < right.length) {
        const l = left[i];
        const r = right[j];
        const cmp = !l ? 1 : !r ? -1 : compareBytes(key(l), key(r));
        if (cmp < 0) {
          const { entry, all } = l as { entry: TreeEntry; all: boolean };
          await this.side(entry, "D", prefix, out, all ? undefined : ps);
          i++;
        } else if (cmp > 0) {
          const { entry, all } = r as { entry: TreeEntry; all: boolean };
          await this.side(entry, "A", prefix, out, all ? undefined : ps);
          j++;
        } else {
          const le = (l as { entry: TreeEntry }).entry;
          const { entry: re, all } = r as { entry: TreeEntry; all: boolean };
          i++;
          j++;
          const same = le.id === re.id && le.mode === re.mode;
          if (same && !this.findCopiesHarder) continue;
          const path = prefix + re.name;
          if (isTree(le.mode) && isTree(re.mode)) {
            await this.diffTrees(le.id, re.id, `${path}/`, out, all ? undefined : ps);
            continue;
          }
          out.push(this.changePair(le, re, path, same));
        }
      }
      return out;
    }
    const left = a ? await this.treeEntries(a) : [];
    const right = b ? await this.treeEntries(b) : [];
    const key = (e: TreeEntry) => (isTree(e.mode) ? `${e.name}/` : e.name);
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      const l = left[i];
      const r = right[j];
      const cmp = !l ? 1 : !r ? -1 : compareBytes(key(l), key(r));
      if (cmp < 0) {
        await this.side(l as TreeEntry, "D", prefix, out);
        i++;
      } else if (cmp > 0) {
        await this.side(r as TreeEntry, "A", prefix, out);
        j++;
      } else {
        const le = l as TreeEntry;
        const re = r as TreeEntry;
        i++;
        j++;
        const same = le.id === re.id && le.mode === re.mode;
        if (same && !this.findCopiesHarder) continue;
        const path = prefix + re.name;
        if (isTree(le.mode) && isTree(re.mode)) {
          await this.diffTrees(le.id, re.id, `${path}/`, out);
          continue;
        }
        out.push(this.changePair(le, re, path, same));
      }
    }
    return out;
  }

  /** A path both sides hold as non-trees (`=` when unchanged, listed by `-C -C`). */
  private changePair(le: TreeEntry, re: TreeEntry, path: string, same: boolean): FilePair {
    const typeChanged = (le.mode & 0o170000) !== (re.mode & 0o170000);
    return {
      status: same ? "=" : typeChanged ? "T" : "M",
      path,
      mode: re.mode,
      id: re.id,
      oldMode: le.mode,
      oldId: le.id,
    };
  }

  private async side(
    e: TreeEntry,
    status: "A" | "D",
    prefix: string,
    out: FilePair[],
    ps?: TreePathspec,
  ): Promise<void> {
    const path = prefix + e.name;
    if (isTree(e.mode)) {
      for (const { entry, all } of await this.interestingEntries(e.id, `${path}/`, ps)) {
        await this.side(entry, status, `${path}/`, out, all ? undefined : ps);
      }
      return;
    }
    out.push(
      status === "D"
        ? { status, path, mode: e.mode, id: undefined, oldMode: e.mode, oldId: e.id }
        : { status, path, mode: e.mode, id: e.id },
    );
  }

  private async handleTag(name: string, tagId: ObjectId): Promise<void> {
    // tags of trees (or of tags of trees) cannot be expressed
    let tagged = await this.taggedOf(tagId);
    let taggedType = await this.typeOf(tagged);
    const direct = { id: tagged, type: taggedType };
    while (taggedType === "tag") {
      tagged = await this.taggedOf(tagged);
      taggedType = await this.typeOf(tagged);
    }
    if (taggedType === "tree") {
      this.warn(
        this.compatibility === "2.43"
          ? `warning: Omitting tag ${tagId},\nsince tags of trees (or tags of tags of trees, etc.) are not supported.`
          : `warning: omitting tag ${tagId},\nsince tags of trees (or tags of tags of trees, etc.) are not supported.`,
      );
      return;
    }
    const raw = await readObjectBytes(this.objects, tagId);
    if (!raw) this.die(`could not read tag ${tagId}`);
    const buf = latin1((raw as { bytes: Uint8Array }).bytes);
    const messageAt = buf.indexOf("\n\n");
    let message: string | undefined;
    if (messageAt >= 0) {
      message = buf.slice(messageAt + 2);
      if (message.includes("\0")) message = message.slice(0, message.indexOf("\0"));
    }
    let messageSize = message?.length ?? 0;
    const headerPart = messageAt >= 0 ? buf.slice(0, messageAt + 2) : buf;
    const taggerAt = headerPart.indexOf("\ntagger ");
    let tagger: string;
    if (taggerAt < 0) {
      tagger = this.fakeMissingTagger
        ? "tagger Unspecified Tagger <unspecified-tagger> 0 +0000"
        : "";
    } else {
      tagger = buf.slice(taggerAt + 1, lineEnd(buf, taggerAt + 1));
      if (this.anonymizer) tagger = this.anonymizer.identLine(tagger);
    }
    if (this.anonymizer) {
      name = this.anonymizer.refname(name);
      if (message !== undefined) {
        message = this.anonymizer.tagMessage(message.slice(0, messageSize));
        messageSize = message.length;
      }
    }

    if (message !== undefined) {
      const sigAt = signatureStartOf(message, this.compatibility);
      if (sigAt < message.length) {
        switch (this.signedTags) {
          case "warn-verbatim":
          case "warn":
            this.warn(`warning: exporting signed tag ${tagId}`);
            break;
          case "verbatim":
          case "ignore":
            break;
          case "warn-strip":
            this.warn(`warning: stripping signature from tag ${tagId}`);
            messageSize = sigAt;
            break;
          case "strip":
            messageSize = sigAt;
            break;
          default:
            this.die(`encountered signed tag ${tagId}; use --signed-tags=<mode> to handle it`);
        }
      }
    }

    let taggedMark = this.marks.get(direct.id) ?? 0;
    if (!taggedMark) {
      switch (this.tagOfFiltered) {
        case "abort":
          this.die(
            `tag ${tagId} tags unexported object; use --tag-of-filtered-object=<mode> to handle it`,
          );
          break;
        case "drop":
          return;
        default:
          if (direct.type === "tag" && !this.markTags) {
            this.die(
              "cannot export nested tags unless --mark-tags is specified.",
              "Error: Cannot export nested tags unless --mark-tags is specified.",
            );
          } else if (direct.type === "commit") {
            const p = this.rewrite(direct.id);
            if (p === null) {
              await this.out(`reset ${bin(name)}\nfrom ${NULL_SHA1}\n\n`);
              return;
            }
            taggedMark = this.marks.get(p) ?? 0;
          } else taggedMark = this.marks.get(direct.id) ?? 0;
      }
    }

    let text = "";
    if (direct.type === "tag") text += `reset ${bin(name)}\nfrom ${NULL_SHA1}\n\n`;
    const short = name.startsWith("refs/tags/") ? name.slice(10) : name;
    text += `tag ${bin(short)}\n`;
    if (this.markTags) text += `mark :${this.markNext(tagId, false)}\n`;
    text += taggedMark ? `from :${taggedMark}\n` : `from ${direct.id}\n`;
    if (this.showOriginalIds) text += `original-oid ${tagId}\n`;
    const shown = (message ?? "").slice(0, messageSize);
    text += `${tagger}${tagger === "" ? "" : "\n"}data ${messageSize}\n${shown}\n`;
    await this.out(text);
  }
}

/**
 * fast-export.c's anonymizers: each kind of token has its own counter and cache (git's
 * static counters and hashmaps), the `--anonymize-map` seeds looked up first. Strings are
 * binary (one character per byte), as the stream is.
 */
class Anonymizer {
  private readonly counters = new Map<string, number>();
  private readonly caches = new Map<string, Map<string, string>>();

  constructor(
    private readonly seeds: ReadonlyMap<string, string>,
    private readonly format: { hexLength: number },
  ) {}

  private next(kind: string): number {
    const n = this.counters.get(kind) ?? 0;
    this.counters.set(kind, n + 1);
    return n;
  }

  /** anonymize_str: the seed, else the cached token, else a new one */
  private token(kind: string, orig: string, generate: () => string): string {
    const seeded = this.seeds.get(orig);
    if (seeded !== undefined) return seeded;
    let cache = this.caches.get(kind);
    if (!cache) {
      cache = new Map();
      this.caches.set(kind, cache);
    }
    let anon = cache.get(orig);
    if (anon === undefined) {
      anon = generate();
      cache.set(orig, anon);
    }
    return anon;
  }

  /** anonymize_path: each component on its own */
  private components(kind: string, path: string, prefix: string): string {
    return path
      .split("/")
      .map((c) => this.token(kind, c, () => `${prefix}${this.next(kind)}`))
      .join("/");
  }

  /** print_path's anonymize_path (a decoded path in, a decoded path out) */
  path(path: string): string {
    return decodeBin(this.components("path", bin(path), "path"));
  }

  /** anonymize_refname: `refs/heads/`, `refs/tags/`, `refs/remotes/` or `refs/` kept */
  refname(name: string): string {
    for (const prefix of ["refs/heads/", "refs/tags/", "refs/remotes/", "refs/"]) {
      if (name.startsWith(prefix)) {
        return prefix + decodeBin(this.components("ref", bin(name.slice(prefix.length)), "ref"));
      }
    }
    return decodeBin(this.components("ref", bin(name), "ref"));
  }

  /** anonymize_blob: not cached (marks already name a blob once) */
  blob(): string {
    return `anonymous blob ${this.next("blob")}`;
  }

  /** anonymize_commit_message */
  commitMessage(): string {
    return `subject ${this.next("subject")}\n\nbody\n`;
  }

  /** anonymize_tag, cached by the message */
  tagMessage(message: string): string {
    return this.token("tag", message, () => `tag message ${this.next("tag")}`);
  }

  /** anonymize_oid: generate_fake_oid's null id ending in a big-endian counter from 1 */
  oid(id: string): string {
    return this.token("oid", id, () => {
      const n = this.next("oid") + 1;
      return n.toString(16).padStart(8, "0").padStart(this.format.hexLength, "0");
    });
  }

  /** anonymize_ident_line: `<header> User N <userN@example.com> <date> <tz>` */
  identLine(line: string): string {
    const space = line.indexOf(" ");
    const header = line.slice(0, space + 1);
    const ident = line.slice(space + 1);
    const split = splitIdentLine(ident);
    if (!split) return `${header}Malformed Ident <malformed@example.com> 0 -0000`;
    const anon = this.token("ident", ident.slice(0, split.mailEnd), () => {
      const n = this.next("ident");
      return `User ${n} <user${n}@example.com>`;
    });
    return `${header}${anon} ${ident.slice(split.dateBegin, split.tzEnd)}`;
  }
}

/**
 * ident.c's split_ident_line, as far as anonymize_ident_line reads it: where the mail ends
 * and the date and zone lie; undefined when there is no mail or no date.
 */
function splitIdentLine(
  line: string,
): { mailEnd: number; dateBegin: number; tzEnd: number } | undefined {
  const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r";
  const lt = line.indexOf("<");
  if (lt < 0) return undefined;
  const mailEnd = line.indexOf(">", lt + 1);
  if (mailEnd < 0) return undefined;
  let cp = line.lastIndexOf(">");
  for (cp++; cp < line.length && isSpace(line[cp]); cp++);
  const digits = (from: number) => {
    let e = from;
    while (e < line.length && /[0-9]/.test(line[e] as string)) e++;
    return e;
  };
  const dateBegin = cp;
  const dateEnd = digits(cp);
  if (cp >= line.length || dateEnd === dateBegin) return undefined;
  for (cp = dateEnd; cp < line.length && isSpace(line[cp]); cp++);
  if (cp >= line.length || (line[cp] !== "+" && line[cp] !== "-")) return undefined;
  const tzEnd = digits(cp + 1);
  if (tzEnd === cp + 1) return undefined;
  return { mailEnd, dateBegin, tzEnd };
}

/** A name as the stream's bytes (a binary string). */
function bin(name: string): string {
  return latin1(encodeGitPath(name));
}

/** A binary string back to a name (the inverse of {@link bin}). */
function decodeBin(text: string): string {
  return decodeGitPath(latin1Bytes(text));
}

function isTree(mode: number): boolean {
  return (mode & 0o170000) === TREE_MODE;
}

function lineEnd(text: string, from: number): number {
  const nl = text.indexOf("\n", from);
  return nl < 0 ? text.length : nl;
}

/** Byte order of two binary strings (or of plain ASCII names). */
function compareBytes(a: string, b: string): number {
  const x = latin1(encodeGitPath(a));
  const y = latin1(encodeGitPath(b));
  return x < y ? -1 : x > y ? 1 : 0;
}

/** fast-export.c's depth_first: 'd/e' before 'd', otherwise byte order. */
function depthFirst(a: string, b: string): number {
  const x = latin1(encodeGitPath(a));
  const y = latin1(encodeGitPath(b));
  const len = Math.min(x.length, y.length);
  const px = x.slice(0, len);
  const py = y.slice(0, len);
  if (px !== py) return px < py ? -1 : 1;
  return y.length - x.length;
}

/** The byte length of a binary string (it is one byte per character). */
function utf8Length(text: string): number {
  return text.length;
}

/** reencode_string(message, "UTF-8", encoding): undefined when it cannot convert. */
function reencodeToUtf8(message: string, encoding: string): string | undefined {
  try {
    const decoded = new TextDecoder(encoding, { fatal: true }).decode(latin1Bytes(message));
    return latin1(new TextEncoder().encode(decoded));
  } catch {
    return undefined;
  }
}

/**
 * revision.c's handle_revision_opt and handle_revision_pseudo_opt options, and diff.c's
 * (diff_opt_parse), as git 2.56 names them: what setup_revisions takes, so an option of
 * these fast-export does not map is refused as not supported rather than with git's usage.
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
    "grep-reflog max-age min-age since since-as-filter until " +
    // diff.c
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

/** revision.c's one-letter options and diff.c's */
const REVISION_SHORT_OPTIONS = "EFPginrtv" + "BCDGIMORSUWXablpsuwz";

/** Whether setup_revisions takes `arg` (see {@link REVISION_OPTIONS}) */
function isRevisionOption(arg: string): boolean {
  if (arg.startsWith("--")) {
    const eq = arg.indexOf("=");
    let name = arg.slice(2, eq < 0 ? undefined : eq);
    if (REVISION_OPTIONS.has(name)) return true;
    // parse-options' negations of diff.c's options
    if (name.startsWith("no-")) name = name.slice(3);
    return REVISION_OPTIONS.has(name);
  }
  return arg.length >= 2 && arg[0] === "-" && REVISION_SHORT_OPTIONS.includes(arg[1] as string);
}
