/**
 * `git am`: applies a series of patches from mailboxes, committing each with the author,
 * date and message of its mail, as git does: the state in `.git/rebase-apply/` (the split
 * mails `0001`..., `next`, `last`, `info`, `msg`, `patch`, `final-commit`,
 * `author-script`, the option files, `abort-safety`), `ORIG_HEAD`, the reflog lines
 * (`am: <subject>`, `am --abort`), the output ("Applying: <subject>", "Patch failed at
 * ...") and the advice, and `--continue`, `--skip`, `--abort`, `--quit`.
 *
 * rerere runs where git's does: on the three-way fallback's conflicts (`--[no-]rerere-autoupdate`,
 * kept in `rerere-autoupdate`), before `--continue`'s commit, `rerere clear` on `--skip`,
 * `--abort` and `--quit`. Not run: the `applypatch-msg`, `pre-applypatch` and
 * `post-applypatch` hooks, and the auto maintenance git starts at the end. Notes are not copied: plain `git am`
 * copies none (only `rebase --apply` does, through `rewritten`).
 */

import {
  type Commit,
  formatPersonIdent,
  type ObjectId,
  type PersonIdent,
} from "@statewalker/vcs-core";
import { parseGitBool } from "@statewalker/vcs-utils";
import { compareGitPaths, encodeGitPath } from "@statewalker/vcs-utils/encoding";
import { wildmatch } from "@statewalker/vcs-working-tree";
import { GitCommand } from "../../git-command.js";
import { RemoteConfigStore } from "../../remote-config/index.js";
import { quotePath } from "../../results/quote-path.js";
import { ApplyCommand } from "../apply/apply-command.js";
import { ApplyEngine, type ApplyIO } from "../apply/apply-engine.js";
import {
  bytesToLatin1,
  latin1ToBytes,
  latin1ToPath,
  latin1ToText,
  pathToLatin1,
  textToLatin1,
} from "../apply/latin1.js";
import { coreBool } from "../core-config.js";
import { DEFAULT_DATE_MODE, showDate } from "../date-format.js";
import { DiffCommand } from "../diff-command.js";
import { localTimezoneOffset, parseGitDate } from "../git-date.js";
import { withoutCrud } from "../git-ident.js";
import { configValue, conflictStyleOf } from "../merge-config.js";
import { ortConfigOptions } from "../merge-drivers.js";
import {
  flatTree,
  indexChangesFromTree,
  OperationState,
  readIndex,
  storeFlatTree,
  storeFlatTreeOver,
  switchTrees,
  treeDelta,
} from "../merge-support.js";
import { stripspace } from "../message-cleanup.js";
import { copyNotesForRebase } from "../notes-support.js";
import { ortResultEntries } from "../ort-merge.js";
import { mergeStoredTrees, storedBase } from "../ort-recursive.js";
import { updateHead, updateHeadExpecting } from "../reflog-messages.js";
import { removeBranchState, resetMerge, resetUnmergedToHead } from "../sequencer-support.js";
import { showCommitBytes } from "../show-commit.js";
import { SigningFailedError, signCommit, signPayload, signRequestOf } from "../signing.js";
import { appendSignoff } from "../trailers.js";
import { mailinfo } from "./mailinfo.js";
import { type MailsplitSource, splitMail } from "./mailsplit.js";
import {
  type AmPatchFormat,
  detectPatchFormat,
  hgPatchToMail,
  stgitPatchToMail,
} from "./patch-format.js";

const DIR = "rebase-apply";

/** What `git am` printed and how it ended. */
export interface AmResult {
  /** 0 done, 128 stopped (a patch that does not apply, an error) */
  exitCode: number;
  output: string;
  errors: string;
}

type Resume =
  | "apply"
  | "continue"
  | "allow-empty"
  | "skip"
  | "abort"
  | "quit"
  | "show-raw"
  | "show-diff";

/** The options `git am` passes to `git apply` (kept in `apply-opt`). */
export interface AmApplyOptions {
  /** `-C<n>` */
  context?: number;
  /** `-p<n>` */
  strip?: number;
  /** `--whitespace=<action>` */
  whitespace?: string;
  /** `--directory=<dir>` */
  directory?: string;
  /** `--exclude=<path>` */
  exclude?: string[];
  /** `--include=<path>` */
  include?: string[];
  /** `--reject` */
  reject?: boolean;
  /** `--ignore-whitespace` */
  ignoreWhitespace?: boolean;
  /** `--ignore-space-change` */
  ignoreSpaceChange?: boolean;
}

/**
 * The `git apply` options `git am` keeps in `apply-opt`, set on an apply: both the first
 * attempt and the 3-way fallback's apply to the fake ancestor take all of them
 * (`run_apply`).
 */
function configureApply(cmd: ApplyCommand, opts: string[]): ApplyCommand {
  for (const a of opts) {
    if (a.startsWith("-C")) cmd.setContext(Number(a.slice(2)));
    else if (a.startsWith("-p")) cmd.setStrip(Number(a.slice(2)));
    else if (a.startsWith("--whitespace=")) cmd.setWhitespace(a.slice(13));
    else if (a.startsWith("--directory=")) cmd.setDirectory(a.slice(12));
    else if (a.startsWith("--exclude=")) cmd.addExclude(a.slice(10));
    else if (a.startsWith("--include=")) cmd.addInclude(a.slice(10));
    else if (a === "--reject") cmd.setReject(true);
    else if (a === "--ignore-whitespace" || a === "--ignore-space-change")
      cmd.setIgnoreWhitespace(true);
  }
  return cmd;
}

/** `sq_quote_buf`. */
function sqQuote(s: string): string {
  return `'${s.replace(/['!]/g, (c) => `'\\${c}'`)}'`;
}

/** `sq_dequote_to_strvec` of what `sqQuote` wrote. */
function sqDequoteAll(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === " ") i++;
    if (i >= s.length) break;
    if (s[i] !== "'") break;
    let cur = "";
    i++;
    for (;;) {
      const c = s[i++];
      if (c === undefined) break;
      if (c === "'") {
        if (s[i] === "\\" && s[i + 2] === "'") {
          cur += s[i + 1];
          i += 3;
          continue;
        }
        break;
      }
      cur += c;
    }
    out.push(cur);
  }
  return out;
}

/**
 * `git am`.
 *
 * @example
 * ```typescript
 * await git.am().addMbox(mboxBytes).setThreeWay(true).call();
 * await git.am().setResume("continue").call();
 * ```
 */
export class AmCommand extends GitCommand<AmResult> {
  private mboxes: {
    content: string;
    name?: string;
    maildir?: { name: string; content: Uint8Array | string }[];
  }[] = [];
  private patchFormat?: AmPatchFormat;
  private fixedClock?: number;
  private resume?: Resume;
  private threeWay?: boolean;
  /** `--[no-]rerere-autoupdate` (undefined: `rerere.autoUpdate`) */
  private rerereAutoUpdate?: boolean;
  private signoff = false;
  private keepCr?: boolean;
  private keep: "t" | "b" | "f" = "f";
  private messageId?: boolean;
  private scissors?: boolean;
  private quotedCr?: "nowarn" | "warn" | "strip";
  private quiet = false;
  private noVerify = false;
  /** `-S[<keyid>]` / `--no-gpg-sign` (undefined: `commit.gpgSign`) */
  private sign?: boolean | string;
  private utf8 = true;
  private ignoreDate = false;
  private committerDateIsAuthorDate = false;
  private mboxrd = false;
  private emptyMode: "stop" | "drop" | "keep" = "stop";
  private applyOptions: AmApplyOptions = {};
  private legacyMessages = false;
  private interactive?: AmInteractiveReader;
  private editor?: AmMessageEditor;
  /** `--rebasing` (hidden): `git rebase --apply`'s session */
  private rebasing = false;
  /** `--resolvemsg=<msg>`: the advice given where a patch stops */
  private resolveMessage?: string;
  private committerOverride?: PersonIdent;
  private out = "";
  private err = "";

  /**
   * A mailbox (mbox) to apply, in order. `name` is its file's name as git shows it in
   * messages (the file argument); a named file's format is detected (from the first one)
   * and it must not be empty, while one without a name reads as standard input (an mbox).
   */
  addMbox(mbox: Uint8Array | string, name?: string): this {
    const content = typeof mbox === "string" ? textToLatin1(mbox) : bytesToLatin1(mbox);
    this.mboxes.push({ content, ...(name !== undefined ? { name } : {}) });
    return this;
  }

  /**
   * A Maildir to apply, in order (`git am <dir>`): its messages, each named by its path in
   * the Maildir (`cur/<file>`, `new/<file>`), split as `git mailsplit` splits a Maildir
   * (`cur/` then `new/`, numbers in names compared as numbers). `name` is the directory as
   * git names it in messages. A Maildir given first is read as mailboxes (git's format
   * detection takes a directory for mbox).
   */
  addMaildir(messages: { name: string; content: Uint8Array | string }[], name: string): this {
    this.mboxes.push({ content: "", name, maildir: messages });
    return this;
  }

  /**
   * `--patch-format=<format>`: mbox, mboxrd, stgit or hg (Mercurial); detected from the
   * first named mailbox when not given. An StGit series (`stgit-series`) names its patch
   * files, which a command given contents cannot open: it is refused.
   */
  setPatchFormat(format: AmPatchFormat): this {
    this.patchFormat = format;
    return this;
  }

  /**
   * The clock (seconds since the epoch) for the dates git takes from it: the author date of
   * `--ignore-date` or of a mail without a `Date:` header, the committer date and the reflog
   * lines (default: the system clock).
   */
  setClock(seconds: number): this {
    this.fixedClock = seconds;
    return this;
  }

  protected override clock(): number {
    return this.fixedClock ?? super.clock();
  }

  /** `--continue`/`--resolved`, `--allow-empty`, `--skip`, `--abort`, `--quit`. */
  setResume(mode: "continue" | "resolved" | "allow-empty" | "skip" | "abort" | "quit"): this {
    this.resume = mode === "resolved" ? "continue" : mode;
    return this;
  }

  /**
   * `--show-current-patch[=raw|diff]`: the mail of the patch that stopped (`raw`, the
   * default) or its diff (`diff`, `rebase-apply/patch`) on stdout, as they stand in
   * `.git/rebase-apply/`; a session of `rebase --apply` shows its original commit
   * (`git show <original-commit>`).
   */
  setShowCurrentPatch(mode: "raw" | "diff" = "raw"): this {
    this.resume = mode === "diff" ? "show-diff" : "show-raw";
    return this;
  }

  /** `-3` / `--3way` (default `am.threeWay`). */
  /**
   * `--rerere-autoupdate` (true) / `--no-rerere-autoupdate` (false): whether resolutions
   * rerere replays when the three-way fallback conflicts are staged (default
   * `rerere.autoUpdate`); kept in the session (`rerere-autoupdate`).
   */
  setRerereAutoUpdate(value: boolean): this {
    this.checkCallable();
    this.rerereAutoUpdate = value;
    return this;
  }

  setThreeWay(value: boolean): this {
    this.threeWay = value;
    return this;
  }

  /** `-s` / `--signoff`. */
  setSignoff(value: boolean): this {
    this.signoff = value;
    return this;
  }

  /** `--keep-cr` (default `am.keepcr`). */
  setKeepCr(value: boolean): this {
    this.keepCr = value;
    return this;
  }

  /** `-k` (true) / `--keep-non-patch` ("non-patch"). */
  setKeep(value: boolean | "non-patch"): this {
    this.keep = value === "non-patch" ? "b" : value ? "t" : "f";
    return this;
  }

  /** `-m` / `--message-id` (default `am.messageid`). */
  setMessageId(value: boolean): this {
    this.messageId = value;
    return this;
  }

  /** `-c` / `--scissors`, `--no-scissors` (default `mailinfo.scissors`). */
  setScissors(value: boolean): this {
    this.scissors = value;
    return this;
  }

  /**
   * `--quoted-cr=<action>`: what mailinfo does with a CRLF line ending of a base64 or
   * quoted-printable body (`warn`, the default from `mailinfo.quotedCr`, warns `quoted CRLF
   * detected`; `strip` drops the CR; `nowarn` keeps it silently). Kept in `quoted-cr` for the
   * whole session.
   */
  setQuotedCr(action: "nowarn" | "warn" | "strip"): this {
    this.quotedCr = action;
    return this;
  }

  /** `--no-verify`: the applypatch-msg and pre-applypatch hooks do not run. */
  setNoVerify(value: boolean): this {
    this.checkCallable();
    this.noVerify = value;
    return this;
  }

  /**
   * `-S` (true) / `--no-gpg-sign` (false): whether to sign the commits; undefined (the
   * default) leaves it to `commit.gpgSign`. Each commit is signed through the host's signer
   * (`GitHostEnvironment.signer`) as git's commit_tree signs it; when it cannot be signed the
   * am fails as git's does (`error: gpg failed to sign the data:`, `fatal: failed to write
   * commit object`, exit 128), the patch left applied to the index in `.git/rebase-apply`
   * and nothing committed.
   */
  setSign(sign: boolean | undefined): this {
    this.checkCallable();
    this.sign = sign;
    return this;
  }

  /** `-S<keyid>`: sign with this key (see {@link setSign}). */
  setSigningKey(keyId: string): this {
    this.checkCallable();
    this.sign = keyId;
    return this;
  }

  /** `-q`. */
  setQuiet(value: boolean): this {
    this.quiet = value;
    return this;
  }

  /** `-u` (default) / `-n`. */
  setUtf8(value: boolean): this {
    this.utf8 = value;
    return this;
  }

  /** `--ignore-date`. */
  setIgnoreDate(value: boolean): this {
    this.ignoreDate = value;
    return this;
  }

  /** `--committer-date-is-author-date`. */
  setCommitterDateIsAuthorDate(value: boolean): this {
    this.committerDateIsAuthorDate = value;
    return this;
  }

  /** `--patch-format=mboxrd`. */
  setMboxrd(value: boolean): this {
    this.mboxrd = value;
    return this;
  }

  /** `--empty=stop|drop|keep`. */
  setEmpty(mode: "stop" | "drop" | "keep"): this {
    this.emptyMode = mode;
    return this;
  }

  /** The options passed through to `git apply`. */
  setApplyOptions(options: AmApplyOptions): this {
    this.applyOptions = options;
    return this;
  }

  /**
   * `--rebasing` (git's hidden option, given by `git rebase --apply`): each mail names the
   * commit it came from (`From <id>`), whose author, message and diff (`diff-tree --binary
   * --full-index`) are taken instead of the mail's (`parse_mail_rebase`, `original-commit`,
   * REBASE_HEAD); the three-way fallback is always on, ORIG_HEAD is left to the rebase, each
   * commit made is listed in `rewritten` (notes copied and post-rewrite told `rebase` at the
   * end) and the state directory is left for the rebase to remove.
   */
  setRebasing(value: boolean): this {
    this.checkCallable();
    this.rebasing = value;
    return this;
  }

  /**
   * The committer of the commits made (a rebase's), in place of the one git resolves from
   * the environment and configuration.
   */
  setCommitter(committer: PersonIdent): this {
    this.checkCallable();
    this.committerOverride = committer;
    return this;
  }

  protected override resolveCommitter(fallback?: Pick<PersonIdent, "name" | "email">): PersonIdent {
    return this.committerOverride ?? super.resolveCommitter(fallback);
  }

  /** `--resolvemsg=<msg>`: the advice given instead of am's where a patch stops. */
  setResolveMessage(message: string | undefined): this {
    this.checkCallable();
    this.resolveMessage = message;
    return this;
  }

  /** git before 2.46 prints the resolve advice on stdout, not as hints. */
  setLegacyMessages(value: boolean): this {
    this.legacyMessages = value;
    return this;
  }

  /**
   * `git am -i` (`--interactive`): before each patch is applied (and before a resolved one
   * is committed), builtin/am.c's `do_interactive` shows its message and asks "Apply?
   * [y]es/[n]o/[e]dit/[v]iew patch/[a]ccept all: ". `reader` answers each such read of
   * standard input with the line typed (only its first letter counts, either case; others
   * ask again), or undefined at the end of input, which stops the am as git dies ("unable to
   * read from stdin; aborting"). `y` applies, `n` skips the patch, `a` applies this one and
   * the rest without asking, `e` hands `final-commit` to {@link setEditor} and asks again
   * with its result, `v` prints the patch (`rebase-apply/patch`, as git's pager shows it).
   * Give it again with `setResume("continue")` to be asked about a resolved patch (git's
   * `am -i --resolved`, which shows the index's diff from HEAD as the patch).
   *
   * @example
   * ```typescript
   * const answers = ["y", "n"];
   * const { output } = await git.am().addMbox(mbox, "mbox")
   *   .setInteractive(() => answers.shift()).call();
   * ```
   */
  setInteractive(reader: AmInteractiveReader | undefined): this {
    this.checkCallable();
    this.interactive = reader;
    return this;
  }

  /**
   * The editor of `git am -i`'s `e`: given the path of `final-commit` and the message, the
   * edited message (taken as it stands), or undefined when it failed (the message is kept).
   */
  setEditor(editor: AmMessageEditor): this {
    this.checkCallable();
    this.editor = editor;
    return this;
  }

  /**
   * `do_interactive`: true when the patch is to be skipped (`n`); `a` turns the questions
   * off for the rest of this run.
   */
  private async doInteractive(st: AmState): Promise<boolean> {
    const reader = this.interactive as AmInteractiveReader;
    for (;;) {
      this.out += `Commit Body is:\n--------------------------\n${st.msg ?? ""}--------------------------\n`;
      const prompt = "Apply? [y]es/[n]o/[e]dit/[v]iew patch/[a]ccept all: ";
      this.out += prompt;
      const reply = await reader({
        prompt,
        message: latin1ToText(st.msg ?? ""),
        output: latin1ToText(this.out),
      });
      if (reply === undefined) this.fatal("unable to read from stdin; aborting");
      const c = reply.charAt(0).toLowerCase();
      if (c === "y") return false;
      if (c === "a") {
        this.interactive = undefined;
        return false;
      }
      if (c === "n") return true;
      if (c === "e") {
        if (!this.editor) continue;
        const path = await this.hooks.gitPath(`${DIR}/final-commit`);
        const edited = await this.editor(
          path,
          latin1ToText((await this.read("final-commit")) ?? ""),
        );
        if (edited !== undefined) {
          const text = textToLatin1(edited);
          await this.write("final-commit", text);
          st.msg = text;
        }
      } else if (c === "v") {
        this.out += (await this.read("patch")) ?? "";
      }
    }
  }

  /** `write_index_patch`: the index's diff from HEAD's tree into `patch`. */
  private async writeIndexPatch(): Promise<void> {
    const head = await this.headId();
    const diff = new DiffCommand(this.workingCopy)
      .sharePromisorRunOf(this)
      .setCached(true)
      .setOldTree(head ?? this.objectFormat.emptyTreeId)
      .setRenames(false)
      .setOptions({
        defaultPrefix: true,
        ignoreConfigNoPrefix: true,
        textconv: false,
        uiConfig: false,
        submoduleFormat: "short",
        orderFile: "",
      });
    await this.write("patch", bytesToLatin1(await diff.callBytes("patch")));
  }

  private state(): OperationState {
    return new OperationState(this.workingCopy.checkout, this.refsStore);
  }

  private say(text: string): void {
    if (!this.quiet) this.out += `${text}\n`;
  }

  private result(exitCode: number): AmResult {
    return { exitCode, output: latin1ToText(this.out), errors: latin1ToText(this.err) };
  }

  async call(): Promise<AmResult> {
    this.checkCallable();
    this.setCallable(false);
    // the index as it is now, before the worktree or a ref is touched: one another writer
    // replaced is read again (git reads the index at its start), unless this instance holds
    // unwritten edits (refused)
    await this.readCurrentIndex();
    try {
      // one worktree operation for every patch applied (attributes read once)
      return await this.inOneOperation(() => this.run());
    } catch (error) {
      if (error instanceof AmStop) return this.result(error.status);
      throw error;
    }
  }

  private fatal(message: string): never {
    this.err += `fatal: ${message}\n`;
    throw new AmStop(128);
  }

  private async read(name: string): Promise<string | undefined> {
    const bytes = await this.workingCopy.checkout.readStateFile?.(`${DIR}/${name}`);
    return bytes ? bytesToLatin1(bytes) : undefined;
  }

  /** `write_file_buf`: the content as it is. */
  private async write(name: string, content: string): Promise<void> {
    await this.workingCopy.checkout.writeStateFile?.(`${DIR}/${name}`, latin1ToBytes(content));
  }

  /** `write_state_text` (`write_file`): the line completed. */
  private async writeText(name: string, content: string): Promise<void> {
    await this.write(name, content && !content.endsWith("\n") ? `${content}\n` : content);
  }

  private async headId(): Promise<ObjectId | undefined> {
    return (await this.refsStore.resolve("HEAD").catch(() => undefined))?.objectId;
  }

  private async run(): Promise<AmResult> {
    const state = this.state();
    const inProgress =
      (await this.read("next")) !== undefined && (await this.read("last")) !== undefined;
    if (inProgress) {
      if (this.mboxes.length)
        this.fatal(`previous rebase directory .git/${DIR} still exists but mbox given.`);
      const mode = this.resume ?? "apply";
      if (mode === "quit") {
        await this.rerereClear();
        await state.remove(DIR);
        return this.result(0);
      }
      if (mode === "abort") return this.abort();
      const st = await this.load();
      if (mode === "show-raw" || mode === "show-diff") return this.showPatch(st, mode);
      if (mode === "skip") {
        await this.rerereClear();
        // am_skip: clean_index(HEAD, HEAD), then the next patch
        const head = await this.headId();
        await this.cleanIndex(head, head);
        await this.next(st);
        return this.amRun(st, false);
      }
      if (mode === "continue" || mode === "allow-empty")
        return this.resolve(st, mode === "allow-empty");
      return this.amRun(st, true);
    }
    if (!this.rebasing && (await state.exists(DIR))) {
      if (this.resume === "abort" || this.resume === "quit") {
        await state.remove(DIR);
        return this.result(0);
      }
      this.fatal(`Stray .git/${DIR} directory found.\nUse "git am --abort" to remove it.`);
    }
    if (this.resume) this.fatal("Resolve operation not in progress, we are not resuming.");
    if (this.interactive && !this.mboxes.length) {
      this.fatal("interactive mode requires patches on the command line");
    }
    return this.setup();
  }

  /** git's show_patch. */
  private async showPatch(st: AmState, mode: "show-raw" | "show-diff"): Promise<AmResult> {
    const original = (await this.read("original-commit"))?.trim();
    if (original) {
      // `git show <original-commit> --`
      this.out += bytesToLatin1(await showCommitBytes(this.workingCopy, original));
      return this.result(0);
    }
    const name = mode === "show-raw" ? String(st.cur).padStart(4, "0") : "patch";
    const content = await this.read(name);
    if (content === undefined) {
      this.fatal(`failed to read '.git/${DIR}/${name}': No such file or directory`);
    }
    this.out += content;
    return this.result(0);
  }

  private async setup(): Promise<AmResult> {
    const state = this.state();
    const bool = (k: string) => {
      const v = configValue(this.workingCopy, k)?.toLowerCase();
      return v === undefined ? undefined : ["true", "yes", "on", "1", ""].includes(v);
    };
    const threeway = this.rebasing || (this.threeWay ?? bool("am.threeWay") ?? false);
    const keepCr = this.keepCr ?? bool("am.keepcr") ?? false;
    const messageId = this.messageId ?? bool("am.messageid") ?? false;
    // detect_patch_format: standard input is a mailbox, a file is looked at
    const first = this.mboxes[0];
    const format =
      this.patchFormat ??
      (this.mboxrd
        ? "mboxrd"
        : first?.name !== undefined && !first.maildir
          ? detectPatchFormat(first.content)
          : "mbox");
    if (!format) {
      this.err += "Patch format detection failed.\n";
      throw new AmStop(128);
    }
    await state.deleteRef("REBASE_HEAD");
    const mails: string[] = [];
    const failSplit = (error: string): never => {
      this.err += `error: ${error}\n`;
      this.fatal("Failed to split patches.");
    };
    const inputs = this.mboxes.length ? this.mboxes : [{ content: "" }];
    if (format === "mbox" || format === "mboxrd") {
      // split_mail_mbox: git mailsplit -d4 -b [--keep-cr] [--mboxrd] -- <paths>
      const sources: MailsplitSource[] = inputs.map((m) =>
        m.maildir
          ? { maildir: m.maildir, name: m.name as string }
          : { mbox: latin1ToBytes(m.content), ...(m.name !== undefined ? { name: m.name } : {}) },
      );
      const split = splitMail(sources, { allowBare: true, keepCr, mboxrd: format === "mboxrd" });
      if (split.exitCode) {
        this.err += split.errors;
        this.fatal("Failed to split patches.");
      }
      for (const f of split.files) mails.push(bytesToLatin1(f.content));
    } else if (format === "stgit-series") {
      // split_mail_stgit_series: one named series file, whose patches are files next to it
      // (this command reads no files: the first one cannot be opened)
      const series = this.mboxes.length === 1 ? this.mboxes[0] : undefined;
      if (!series || series.name === undefined)
        failSplit("Only one StGIT patch series can be applied at once");
      const { name, content } = series as { name: string; content: string };
      const slash = name.replace(/\/+$/, "").lastIndexOf("/");
      const dir = slash < 0 ? "." : slash === 0 ? "/" : name.slice(0, slash);
      const first = content
        .split("\n")
        .find((l, i, all) => !l.startsWith("#") && (l || i < all.length - 1));
      if (first !== undefined)
        failSplit(`could not open '${dir}/${first}' for reading: No such file or directory`);
      // no patches: split_mail_conv reads standard input
      mails.push(stgitPatchToMail(""));
    } else {
      for (const mbox of inputs) {
        if (mbox.maildir) failSplit(`could not open '${mbox.name}' for reading: Is a directory`);
        if (format === "stgit") mails.push(stgitPatchToMail(mbox.content));
        else {
          const r = hgPatchToMail(mbox.content);
          if ("error" in r) {
            this.err += `error: ${r.error}\n`;
            failSplit(`could not parse patch '${mbox.name ?? "-"}'`);
          }
          mails.push((r as { mail: string }).mail);
        }
      }
    }
    let n = 0;
    for (const mail of mails) await this.write(String(++n).padStart(4, "0"), mail);
    await this.writeText("threeway", threeway ? "t" : "f");
    await this.writeText("quiet", this.quiet ? "t" : "f");
    await this.writeText("sign", this.signoff ? "t" : "f");
    await this.writeText("utf8", this.utf8 ? "t" : "f");
    if (this.rerereAutoUpdate !== undefined) {
      await this.writeText("rerere-autoupdate", this.rerereAutoUpdate ? "t" : "f");
    }
    await this.writeText("keep", this.keep);
    await this.writeText("messageid", messageId ? "t" : "f");
    await this.writeText("scissors", this.scissors === undefined ? "" : this.scissors ? "t" : "f");
    await this.writeText("quoted-cr", this.quotedCr ?? "");
    await this.writeText(
      "apply-opt",
      this.applyArgs()
        .map((a) => ` ${sqQuote(a)}`)
        .join(""),
    );
    await this.writeText(this.rebasing ? "rebasing" : "applying", "");
    const head = await this.headId();
    if (head) {
      await this.writeText("abort-safety", head);
      if (!this.rebasing) await state.setRef("ORIG_HEAD", head);
    } else {
      await this.writeText("abort-safety", "");
      if (!this.rebasing) await state.removeRef("ORIG_HEAD");
    }
    await this.writeText("next", "1");
    await this.writeText("last", String(n));
    return this.amRun(await this.load(), false);
  }

  private applyArgs(): string[] {
    const o = this.applyOptions;
    const args: string[] = [];
    if (o.context !== undefined) args.push(`-C${o.context}`);
    if (o.strip !== undefined) args.push(`-p${o.strip}`);
    if (o.whitespace !== undefined) args.push(`--whitespace=${o.whitespace}`);
    if (o.directory !== undefined) args.push(`--directory=${o.directory}`);
    for (const e of o.exclude ?? []) args.push(`--exclude=${e}`);
    for (const e of o.include ?? []) args.push(`--include=${e}`);
    if (o.reject) args.push("--reject");
    if (o.ignoreWhitespace) args.push("--ignore-whitespace");
    if (o.ignoreSpaceChange) args.push("--ignore-space-change");
    return args;
  }

  private async load(): Promise<AmState> {
    const t = async (name: string) => (await this.read(name))?.trim() ?? "";
    const st: AmState = {
      cur: Number.parseInt(await t("next"), 10),
      last: Number.parseInt(await t("last"), 10),
      threeway: (await t("threeway")) === "t",
      quiet: (await t("quiet")) === "t",
      signoff: (await t("sign")) === "t",
      utf8: (await t("utf8")) === "t",
      keep: ((await t("keep")) || "f") as "t" | "b" | "f",
      messageId: (await t("messageid")) === "t",
      scissors: await t("scissors"),
      quotedCr: await t("quoted-cr"),
      applyOpts: sqDequoteAll(await t("apply-opt")),
      rebasing: (await this.read("rebasing")) !== undefined,
    };
    const orig = await t("original-commit");
    if (orig) st.origCommit = orig;
    const script = await this.read("author-script");
    if (script !== undefined) {
      const get = (k: string) => {
        const m = new RegExp(`^${k}=(.*)$`, "m").exec(script);
        return m ? (sqDequoteAll(m[1] as string)[0] ?? "") : undefined;
      };
      st.author = {
        name: get("GIT_AUTHOR_NAME") ?? "",
        email: get("GIT_AUTHOR_EMAIL") ?? "",
        date: get("GIT_AUTHOR_DATE") ?? "",
      };
    }
    st.msg = await this.read("final-commit");
    this.quiet = st.quiet;
    return st;
  }

  private async next(st: AmState): Promise<void> {
    const state = this.state();
    st.author = undefined;
    st.msg = undefined;
    st.origCommit = undefined;
    await state.remove(`${DIR}/author-script`, `${DIR}/final-commit`, `${DIR}/original-commit`);
    // am_next: REBASE_HEAD deleted whether it exists or not (the hook hears it either way)
    await state.deleteRef("REBASE_HEAD");
    await this.writeText("abort-safety", (await this.headId()) ?? "");
    st.cur++;
    await this.writeText("next", String(st.cur));
  }

  private firstLine(msg: string): string {
    const nl = msg.indexOf("\n");
    return nl < 0 ? msg : msg.slice(0, nl);
  }

  private async indexHasChanges(): Promise<string[]> {
    const head = await this.headId();
    const tree = head ? (await this.commits.load(head))?.tree : undefined;
    const { index } = await readIndex(this.staging);
    return indexChangesFromTree(index, this.trees, tree);
  }

  /** `die_user_resolve`: the advice, then the stop. */
  private async dieUserResolve(): Promise<never> {
    const bool = (k: string) => {
      const v = configValue(this.workingCopy, k)?.toLowerCase();
      return v === undefined ? undefined : ["true", "yes", "on", "1", ""].includes(v);
    };
    const patchEmptyAndClean =
      bool("advice.amWorkDir") !== false &&
      (await this.patchIsEmpty()) &&
      (await this.indexHasChanges()).length === 0;
    if (bool("advice.mergeConflict") === false && !this.legacyMessages) throw new AmStop(128);
    if (this.resolveMessage !== undefined) {
      const lines = this.resolveMessage.split("\n");
      if (this.legacyMessages) this.out += `${lines.join("\n")}\n`;
      else {
        for (const l of lines) this.err += l ? `hint: ${l}\n` : "hint:\n";
        this.err += 'hint: Disable this message with "git config set advice.mergeConflict false"\n';
      }
      throw new AmStop(128);
    }
    const cmd = this.interactive ? "git am -i" : "git am";
    const lines = [
      `When you have resolved this problem, run "${cmd} --continue".`,
      `If you prefer to skip this patch, run "${cmd} --skip" instead.`,
      ...(patchEmptyAndClean
        ? [`To record the empty patch as an empty commit, run "${cmd} --allow-empty".`]
        : []),
      `To restore the original branch and stop patching, run "${cmd} --abort".`,
    ];
    if (this.legacyMessages) this.out += `${lines.join("\n")}\n`;
    else {
      for (const l of lines) this.err += `hint: ${l}\n`;
      this.err += 'hint: Disable this message with "git config set advice.mergeConflict false"\n';
    }
    throw new AmStop(128);
  }

  private async patchIsEmpty(): Promise<boolean> {
    const p = await this.read("patch");
    return p === undefined || p.length === 0;
  }

  private async amRun(st: AmState, resume0: boolean): Promise<AmResult> {
    const state = this.state();
    let resume = resume0;
    await state.remove(`${DIR}/dirtyindex`);
    const dirty = await this.indexHasChanges();
    if (dirty.length) {
      await this.writeText("dirtyindex", "t");
      this.fatal(`Dirty index: cannot apply patches (dirty: ${dirty.join(" ")})`);
    }
    while (st.cur <= st.last) {
      const name = String(st.cur).padStart(4, "0");
      const mail = await this.read(name);
      if (mail === undefined) {
        await this.next(st);
        resume = false;
        continue;
      }
      if (resume) {
        if (st.msg === undefined)
          this.fatal(`cannot resume: .git/${DIR}/final-commit does not exist.`);
        if (!st.author) this.fatal(`cannot resume: .git/${DIR}/author-script does not exist.`);
      } else if (st.rebasing) {
        await this.parseMailRebase(st, mail, name);
        let msg = st.msg as string;
        if (st.signoff) {
          const c = this.resolveCommitter();
          msg = appendSignoff(msg, pathToLatin1(`Signed-off-by: ${c.name} <${c.email}>\n`));
          st.msg = msg;
        }
        const a = st.author as { name: string; email: string; date: string };
        await this.writeText(
          "author-script",
          `GIT_AUTHOR_NAME=${sqQuote(a.name)}\nGIT_AUTHOR_EMAIL=${sqQuote(a.email)}\nGIT_AUTHOR_DATE=${sqQuote(a.date)}\n`,
        );
        await this.write("final-commit", msg);
      } else {
        // setup_mailinfo: mailinfo.scissors and mailinfo.quotedCr, then the session's options
        const config = this.mailinfoConfig();
        const quotedCr = (st.quotedCr || config.quotedCr) as "nowarn" | "warn" | "strip";
        const useScissors = st.scissors ? st.scissors === "t" : config.scissors;
        const mi = mailinfo(mail, {
          keepSubject: st.keep === "t",
          keepNonPatchBrackets: st.keep === "b",
          addMessageId: st.messageId,
          useScissors,
          quotedCr,
          utf8: st.utf8,
          // metainfo_charset: get_commit_output_encoding()
          charset: configValue(this.workingCopy, "i18n.commitEncoding") ?? "UTF-8",
        });
        await this.write("info", mi.info);
        await this.write("msg", mi.msg);
        await this.write("patch", mi.patch);
        this.err += mi.errors;
        if (mi.failed) this.fatal("could not parse patch");
        if (mi.formatFlowed)
          this.err +=
            "warning: Patch sent with format=flowed; space at the end of lines might be lost.\n";
        if (mi.author === "Mail System Internal Data") {
          await this.next(st);
          continue;
        }
        let msg = `${mi.subject}\n\n${mi.msg}`;
        msg = stripspace(msg);
        if (st.signoff) {
          const c = this.resolveCommitter();
          msg = appendSignoff(msg, pathToLatin1(`Signed-off-by: ${c.name} <${c.email}>\n`));
        }
        st.author = { name: mi.author, email: mi.email, date: mi.date };
        st.msg = msg;
        await this.writeText(
          "author-script",
          `GIT_AUTHOR_NAME=${sqQuote(mi.author)}\nGIT_AUTHOR_EMAIL=${sqQuote(mi.email)}\nGIT_AUTHOR_DATE=${sqQuote(mi.date)}\n`,
        );
        await this.write("final-commit", msg);
      }
      if (this.interactive && (await this.doInteractive(st))) {
        await this.next(st);
        resume = false;
        continue;
      }
      let msg = st.msg as string;
      let toKeep = false;
      if (await this.patchIsEmpty()) {
        if (this.emptyMode === "drop") {
          this.say(`Skipping: ${this.firstLine(msg)}`);
          await this.next(st);
          resume = false;
          continue;
        }
        if (this.emptyMode === "keep") {
          toKeep = true;
          this.say(`Creating an empty commit: ${this.firstLine(msg)}`);
        } else {
          this.out += "Patch is empty.\n";
          await this.dieUserResolve();
        }
      }
      // run_applypatch_msg_hook (not with --no-verify): it may edit final-commit, which is
      // read back; a refusal stops the am with its state kept
      if (!this.noVerify) {
        const hooked = await this.runAmHook("applypatch-msg", [
          await this.hooks.gitPath(`${DIR}/final-commit`),
        ]);
        if (hooked && hooked.exitCode !== 0) throw new AmStop(1);
      }
      if (this.hooks.enabled) {
        const text = await this.read("final-commit");
        if (text === undefined) {
          this.fatal(`'.git/${DIR}/final-commit' was deleted by the applypatch-msg hook`);
        }
        msg = text;
        st.msg = text;
      }
      if (!toKeep) {
        this.say(`Applying: ${this.firstLine(msg)}`);
        let status = await this.runApply(st);
        if (status && st.threeway) {
          status = await this.fallBackThreeway(st, msg);
          // the patch applied to an earlier tree merges into what HEAD has already
          if (!status && !(await this.indexHasChanges()).length) {
            this.say("No changes -- Patch already applied.");
            await this.next(st);
            resume = false;
            continue;
          }
        }
        if (status) {
          this.out += `Patch failed at ${name} ${this.firstLine(msg)}\n`;
          this.err += "hint: Use 'git am --show-current-patch=diff' to see the failed patch\n";
          await this.dieUserResolve();
        }
      }
      await this.doCommit(st);
      await this.next(st);
      resume = false;
    }
    // the commits a rebasing session made: their notes copied, post-rewrite told "rebase"
    const rewritten = await this.read("rewritten");
    if (rewritten) {
      await copyNotesForRebase(this.notesContext(), latin1ToText(rewritten));
      await this.hooks.run("post-rewrite", { args: ["rebase"], stdin: latin1ToText(rewritten) });
    }
    // a rebasing session's state is the rebase's to remove
    if (!st.rebasing) await state.remove(DIR);
    return this.result(0);
  }

  /**
   * `parse_mail_rebase`: the commit the mail names (`From <id>`) gives the author, the date
   * (`show_ident_date`, git's default format), the message and the patch
   * (`write_commit_patch`); `original-commit` and REBASE_HEAD name it.
   */
  private async parseMailRebase(st: AmState, mail: string, name: string): Promise<void> {
    const m = /^From ([0-9a-f]+)/.exec(mail.slice(0, mail.indexOf("\n") >>> 0));
    const id = m?.[1];
    const commit =
      id && id.length === this.objectFormat.hexLength
        ? await this.commits.load(id).catch(() => undefined)
        : undefined;
    if (!id || !commit) this.fatal(`could not parse .git/${DIR}/${name}`);
    const author = commit.author;
    // get_commit_info splits the author line: one without `<...>` dies, one without a date
    // shows time 0 (show_ident_date of a "person only" ident)
    if (author.malformed === "ident") this.fatal(`invalid ident line: ${author.raw ?? ""}`);
    const dated = author.malformed ? { timestamp: 0, tzOffset: "+0000" } : author;
    st.author = {
      name: pathToLatin1(author.name),
      email: pathToLatin1(author.email),
      date: showDate(dated.timestamp, dated.tzOffset, DEFAULT_DATE_MODE),
    };
    st.msg = pathToLatin1(commit.message);
    const parent = commit.parents[0];
    const diff = new DiffCommand(this.workingCopy)
      .sharePromisorRunOf(this)
      .setOldTree(parent ?? this.objectFormat.emptyTreeId)
      .setNewTree(id)
      // write_commit_patch: repo_init_revisions without the diff UI defaults, no renames
      .setRenames(false)
      .setOptions({
        binaryPatch: true,
        fullIndex: true,
        defaultPrefix: true,
        ignoreConfigNoPrefix: true,
        textconv: false,
        uiConfig: false,
        submoduleFormat: "short",
        orderFile: "",
      });
    await this.write("patch", bytesToLatin1(await diff.callBytes("patch")));
    st.origCommit = id;
    await this.writeText("original-commit", id);
    await this.state().setRef("REBASE_HEAD", id);
  }

  /**
   * `setup_mailinfo`'s config (`git_mailinfo_config`, in config order): `mailinfo.scissors`
   * and `mailinfo.quotedCr`; a value git refuses dies as git's config callback does.
   */
  private mailinfoConfig(): { scissors: boolean; quotedCr: "nowarn" | "warn" | "strip" } {
    const out: { scissors: boolean; quotedCr: "nowarn" | "warn" | "strip" } = {
      scissors: false,
      quotedCr: "warn",
    };
    if (!this.workingCopy.config) return out;
    const store = RemoteConfigStore.from(this.workingCopy);
    const where = (key: string, file?: string, line?: number) =>
      file !== undefined && line !== undefined
        ? `bad config variable '${key}' in file '${file}' at line ${line}`
        : `unable to parse '${key}' from command-line config`;
    const entries = store.entriesWithOriginFor(["mailinfo.scissors", "mailinfo.quotedcr"]) ?? [
      ...store
        .valuesWithOrigin("mailinfo.scissors")
        .map((e) => ({ ...e, key: "mailinfo.scissors" })),
      ...store
        .valuesWithOrigin("mailinfo.quotedcr")
        .map((e) => ({ ...e, key: "mailinfo.quotedcr" })),
    ];
    for (const e of entries) {
      if (e.key === "mailinfo.scissors") {
        const v = e.text === undefined ? true : parseGitBool(e.text);
        if (v === undefined) this.fatal(`bad boolean config value '${e.text}' for '${e.key}'`);
        out.scissors = v;
      } else if (e.text === undefined) {
        this.err += `error: missing value for '${e.key}'\n`;
        this.fatal(where(e.key, e.file, e.line));
      } else if (e.text === "nowarn" || e.text === "warn" || e.text === "strip") {
        out.quotedCr = e.text;
      } else {
        this.err += `error: bad action '${e.text}' for '${e.key}'\n`;
        this.fatal(where(e.key, e.file, e.line));
      }
    }
    return out;
  }

  private async runApply(st: AmState): Promise<number> {
    const patch = (await this.read("patch")) ?? "";
    const cmd = new ApplyCommand(this.workingCopy)
      .sharePromisorRunOf(this)
      .addPatch(latin1ToBytes(patch), `.git/${DIR}/patch`)
      .setIndex(true)
      .setLegacyMessages(this.legacyMessages);
    configureApply(cmd, st.applyOpts);
    if (st.threeway) cmd.setVerbose(false);
    const r = await cmd.call();
    this.out += pathToLatin1(r.output);
    this.err += pathToLatin1(r.errors);
    return r.exitCode;
  }

  /** `fall_back_threeway`: the patch applied to the blobs it names, merged into HEAD. */
  private async fallBackThreeway(st: AmState, msg: string): Promise<number> {
    const head = await this.headId();
    const ourTree = head ? (await this.commits.load(head))?.tree : undefined;
    const patch = (await this.read("patch")) ?? "";
    // build_fake_ancestor (git apply --build-fake-ancestor)
    const parser = new ApplyEngine(
      undefined as unknown as ApplyIO,
      () => undefined,
      async () => 0,
      (pattern, text) => wildmatch(latin1ToPath(pattern), latin1ToPath(text)),
    );
    for (const a of st.applyOpts) {
      // --include/--exclude limit the patches the fake ancestor is built from too
      if (a.startsWith("--exclude=") || a.startsWith("--include=")) {
        const include = a.startsWith("--include=");
        parser.limitByName.push({ pattern: pathToLatin1(a.slice(10)), include });
        if (include) parser.hasInclude = true;
      } else if (a.startsWith("-p")) {
        parser.pValue = Number(a.slice(2));
        parser.pValueKnown = true;
      } else if (a.startsWith("--directory="))
        parser.root = pathToLatin1(`${a.slice(12).replace(/\/?$/, "/")}`);
    }
    parser.apply = false;
    const list = await parser.parsePatches({
      text: patch,
      name: `.git/${DIR}/patch`,
      fromFile: true,
    });
    this.err += parser.stderr;
    const fake = new Map<string, { mode: number; objectId: string }>();
    const resolver = this.revisionResolver();
    let failed: string | undefined = typeof list === "number" ? "" : undefined;
    const { index } = await readIndex(this.staging);
    for (const p of typeof list === "number" ? [] : list) {
      const name = latin1ToPath((p.oldName ?? p.newName) as string);
      if (p.isNew > 0) continue;
      let oid: string | undefined;
      try {
        oid = /^[0-9a-f]{4,64}$/.test(p.oldOidPrefix)
          ? await resolver.resolve(p.oldOidPrefix)
          : undefined;
        if (oid && !(await this.blobs.has(oid))) oid = undefined;
      } catch {
        oid = undefined;
      }
      if (!oid) {
        if (!p.linesAdded && !p.linesDeleted) {
          oid = index.get(latin1ToPath(p.oldName as string))?.objectId;
          if (!oid) {
            failed = `mode change for ${name}, which is not in current HEAD`;
            break;
          }
        } else {
          failed = `sha1 information is lacking or useless (${name}).`;
          break;
        }
      }
      // make_cache_entry's create_ce_mode: a pure rename carries no mode, a regular file's
      // permissions collapse to 644 or 755
      const m = p.oldMode;
      const mode =
        (m & 0o170000) === 0o120000
          ? 0o120000
          : (m & 0o170000) === 0o040000 || (m & 0o170000) === 0o160000
            ? 0o160000
            : m & 0o100
              ? 0o100755
              : 0o100644;
      fake.set(name, { mode, objectId: oid });
    }
    if (failed !== undefined) {
      if (failed) this.err += `error: ${failed}\n`;
      this.err += "error: could not build fake ancestor\n";
      return 1;
    }
    const flatOf = (m: Map<string, { mode: number; objectId: string }>) =>
      new Map([...m].map(([k, v]) => [k, { mode: v.mode, objectId: v.objectId }] as const));
    const baseTree = await storeFlatTree(this.trees, flatOf(fake));
    this.say("Using index info to reconstruct a base tree...");
    if (!this.quiet) {
      const ours = await flatTree(this.trees, ourTree);
      for (const path of [...fake.keys()].sort(compareGitPaths)) {
        const e = fake.get(path) as { mode: number; objectId: string };
        const o = ours.get(path);
        if (!o) this.out += `A\t${pathToLatin1(quotePath(path))}\n`;
        else if (o.objectId !== e.objectId || o.mode !== e.mode)
          this.out += `M\t${pathToLatin1(quotePath(path))}\n`;
      }
    }
    // run_apply on the fake ancestor's index
    const apply = new ApplyCommand(this.workingCopy)
      .sharePromisorRunOf(this)
      .addPatch(latin1ToBytes(patch), `.git/${DIR}/patch`)
      .setTemporaryIndex(fake)
      .setLegacyMessages(this.legacyMessages);
    configureApply(apply, st.applyOpts);
    const applied = await apply.call();
    this.out += pathToLatin1(applied.output);
    this.err += pathToLatin1(applied.errors);
    if (applied.exitCode || !applied.index) {
      this.err +=
        "error: Did you hand edit your patch?\nIt does not apply to blobs recorded in its index.\n";
      return 1;
    }
    const theirTree = await storeFlatTree(this.trees, flatOf(applied.index));
    this.say("Falling back to patching base and 3-way merge...");
    const subject = latin1ToPath(this.firstLine(msg));
    const merge = await mergeStoredTrees(
      { trees: this.trees, blobs: this.blobs },
      storedBase(baseTree, "constructed fake ancestor", () => flatTree(this.trees, baseTree)),
      ourTree,
      theirTree,
      {
        oursLabel: "HEAD",
        theirsLabel: subject,
        baseLabel: "constructed fake ancestor",
        style: conflictStyleOf(this.workingCopy),
        ignoreCase: coreBool(this.workingCopy, "ignorecase", false),
        ...ortConfigOptions(this.workingCopy, this.worktreeAccess, {
          commandRunner: this.mergeDriverCommands,
        }),
        directoryRenames: "false",
      },
    );
    const target = await ortResultEntries(this.blobs, merge);
    const treeId = await storeFlatTreeOver(this.trees, ourTree, merge.ours, target);
    const conflicts = [...merge.conflicts.values()];
    const delta = await treeDelta(this.trees, ourTree, treeId);
    const refused = await switchTrees(this.sequencerContext(), delta.from, delta.to, {
      action: "merge",
      operation: "merge",
      conflicts,
      targetTree: treeId,
    });
    if (refused) {
      this.err += `${pathToLatin1(refused.message)}\n`;
      this.err += "error: Failed to merge in the changes.\n";
      return 1;
    }
    if (!this.quiet) for (const m of merge.messages) this.out += `${pathToLatin1(m)}\n`;
    if (conflicts.length || !merge.clean) {
      await this.state().setRef("AUTO_MERGE", treeId);
      // fall_back_threeway: rerere with the session's --[no-]rerere-autoupdate
      const saved = (await this.read("rerere-autoupdate"))?.trim();
      const lines = await this.rerere(
        saved === "t" ? { autoUpdate: true } : saved === "f" ? { autoUpdate: false } : {},
      );
      for (const line of lines) this.err += `${pathToLatin1(line)}\n`;
      this.err += "error: Failed to merge in the changes.\n";
      return 1;
    }
    return 0;
  }

  /** Runs an am hook, its output (git's stderr) added to the am's in order. */
  private async runAmHook(name: string, args: string[] = []) {
    if (!this.hooks.enabled) return undefined;
    const before = this.hooks.output.length;
    const result = await this.hooks.run(name, { args });
    this.err += this.hooks.output.slice(before);
    return result;
  }

  private async doCommit(st: AmState): Promise<void> {
    // do_commit's pre-applypatch (not with --no-verify): a refusal exits 1, the patch applied
    // and the am stopped (the index git commits is the one in memory: what the hook changed
    // in the index file is not seen)
    if (!this.noVerify && this.hooks.enabled) {
      const pre = await this.runAmHook("pre-applypatch");
      if (pre && pre.exitCode !== 0) throw new AmStop(1);
    }
    const tree = await this.staging.writeTree(this.trees);
    const head = await this.headId();
    if (!head) {
      if (!this.quiet) this.err += "applying to an empty history\n";
    }
    const a = st.author as { name: string; email: string; date: string };
    if (!a.name) this.fatal(`empty ident name (for <${a.email}>) not allowed`);
    if (!withoutCrud(a.name)) this.fatal(`name consists only of disallowed characters: ${a.name}`);
    // fmt_ident: crud trimmed; no date (--ignore-date, a mail without Date:) is now, not
    // GIT_AUTHOR_DATE
    const date = this.ignoreDate ? "" : a.date;
    const parsed = date ? parseGitDate(date) : undefined;
    if (date && !parsed) this.fatal(`invalid date format: ${date}`);
    const now = this.clock();
    let author: PersonIdent = {
      name: withoutCrud(a.name),
      email: withoutCrud(a.email),
      ...(parsed ?? { timestamp: now, tzOffset: localTimezoneOffset(now) }),
    };
    let committer = this.resolveCommitter();
    if (this.committerDateIsAuthorDate)
      committer = { ...committer, timestamp: author.timestamp, tzOffset: author.tzOffset };
    // commit_tree's ensure_utf8: bytes that are not UTF-8 read as Latin-1
    let msg = st.msg as string;
    const commitEncoding = configValue(this.workingCopy, "i18n.commitEncoding");
    if (isUtf8Encoding(commitEncoding)) {
      const fixed = [author.name, author.email, msg].map(ensureUtf8);
      const committerFixed = [committer.name, committer.email].map((v) =>
        ensureUtf8(pathToLatin1(v)),
      );
      if ([...fixed, ...committerFixed].some((f) => f.changed)) {
        this.err +=
          "Warning: commit message did not conform to UTF-8.\nYou may want to amend it after fixing the message, or set the config\nvariable i18n.commitEncoding to the encoding your project uses.\n";
      }
      author = { ...author, name: (fixed[0] as Fixed).text, email: (fixed[1] as Fixed).text };
      msg = (fixed[2] as Fixed).text;
      committer = {
        ...committer,
        name: latin1ToPath((committerFixed[0] as Fixed).text),
        email: latin1ToPath((committerFixed[1] as Fixed).text),
      };
    }
    author = { ...author, name: latin1ToPath(author.name), email: latin1ToPath(author.email) };
    const message = latin1ToPath(msg);
    const parents = head ? [head] : [];
    // commit_tree_extended signs before writing: when it cannot, git's failure and nothing
    // written
    const sign = signRequestOf(this.workingCopy, this.sign);
    const objects = this.workingCopy.history?.objects;
    let id: ObjectId;
    if (!isUtf8Encoding(commitEncoding) && objects) {
      // commit_tree_extended: the `encoding` header, the message and idents as their bytes
      let head = `tree ${tree}\n`;
      for (const p of parents) head += `parent ${p}\n`;
      head += `author ${formatPersonIdent(author)}\ncommitter ${formatPersonIdent(committer)}\n`;
      head += `encoding ${commitEncoding}\n`;
      const body = `\n${message}`;
      let header = "";
      if (sign !== undefined) {
        const payload = encodeGitPath(head + body);
        const signBytes = async (bytes: Uint8Array) =>
          latin1ToPath(
            bytesToLatin1(
              await this.signOrDie((cwd) =>
                signPayload(this.workingCopy, sign, bytes, {
                  committer,
                  tail: [],
                  ...(cwd !== undefined ? { cwd } : {}),
                }),
              ),
            ),
          );
        // add_header_signature: the header (`gpgsig`, `gpgsig-sha256` in a SHA-256
        // repository) after the other headers, continuation lines indented
        const headerOf = (name: string, signature: string) =>
          `${name} ${(signature.endsWith("\n") ? signature.slice(0, -1) : signature).split("\n").join("\n ")}\n`;
        const signatures = [
          { name: this.objectFormat.signatureHeader, value: await signBytes(payload) },
        ];
        // commit_tree_extended with a compatibility object format: the converted commit
        // signed too, both signatures in both objects, `gpgsig` (SHA-1) first
        const compat = objects.compat;
        if (compat) {
          const compatPayload = await compat.convertToCompat("commit", payload);
          signatures.push({
            name: compat.compat.signatureHeader,
            value: await signBytes(compatPayload),
          });
          signatures.sort((a, b) => (a.name === "gpgsig" ? -1 : b.name === "gpgsig" ? 1 : 0));
        }
        header = signatures.map((s) => headerOf(s.name, s.value)).join("");
      }
      id = await objects.putUnsized("commit", [encodeGitPath(head + header + body)]);
    } else {
      let commit: Commit = { tree, parents, author, committer, message };
      if (sign !== undefined) {
        commit = await this.signOrDie((cwd) =>
          signCommit(this.workingCopy, sign, commit, {
            tail: [],
            ...(cwd !== undefined ? { cwd } : {}),
          }),
        );
      }
      id = await this.commits.store(commit);
    }
    const action = this.reflogAction("am");
    // do_commit's update_ref("HEAD", commit, old_oid): HEAD expecting the commit it left
    await updateHeadExpecting(
      this.refsStore,
      id,
      head,
      // the subject as the mail had it, before commit_tree's UTF-8 fixup
      this.reflogLine(`${action}: ${latin1ToPath(this.firstLine(st.msg as string))}`, committer),
    );
    if (st.rebasing && st.origCommit) {
      const rewritten = (await this.read("rewritten")) ?? "";
      await this.write("rewritten", `${rewritten}${st.origCommit} ${id}\n`);
    }
    await this.runAmHook("post-applypatch");
  }

  /**
   * Runs a signing (`run(cwd)`, the signing program in the worktree top) as do_commit's
   * commit_tree: a signature that cannot be made adds gpg's lines and dies with `fatal:
   * failed to write commit object` (exit 128), or as the signing itself died.
   */
  private async signOrDie<T>(run: (cwd: string | undefined) => Promise<T>): Promise<T> {
    let cwd: string | undefined;
    try {
      cwd = await this.hooks.hostWorkingDirectory();
    } catch {
      cwd = undefined;
    }
    try {
      return await run(cwd);
    } catch (error) {
      if (!(error instanceof SigningFailedError)) throw error;
      const lines = error.message.split("\n");
      this.err += `${lines.map(pathToLatin1).join("\n")}\n`;
      // the signing died itself (ssh without a key): nothing follows
      if (lines[lines.length - 1]?.startsWith("fatal: ")) throw new AmStop(128);
      this.fatal("failed to write commit object");
    }
  }

  private async resolve(st: AmState, allowEmpty: boolean): Promise<AmResult> {
    if (st.msg === undefined) this.fatal(`cannot resume: .git/${DIR}/final-commit does not exist.`);
    if (!st.author) this.fatal(`cannot resume: .git/${DIR}/author-script does not exist.`);
    this.say(`Applying: ${this.firstLine(st.msg)}`);
    if (!(await this.indexHasChanges()).length) {
      if (allowEmpty && (await this.patchIsEmpty())) {
        this.out += "No changes - recorded it as an empty commit.\n";
      } else {
        this.out +=
          "No changes - did you forget to use 'git add'?\nIf there is nothing left to stage, chances are that something else\nalready introduced the same changes; you might want to skip this patch.\n";
        await this.dieUserResolve();
      }
    }
    const { unmerged } = await readIndex(this.staging);
    if (unmerged.length) {
      this.out +=
        "You still have unmerged paths in your index.\nYou should 'git add' each file with resolved conflicts to mark them as such.\nYou might run `git rm` on a file to accept \"deleted by them\" for it.\n";
      await this.dieUserResolve();
    }
    if (this.interactive) {
      await this.writeIndexPatch();
      if (await this.doInteractive(st)) {
        await this.next(st);
        return this.amRun(await this.load(), false);
      }
    }
    // am_resolve: the resolutions recorded before the commit
    for (const line of await this.rerere()) this.err += `${pathToLatin1(line)}\n`;
    await this.doCommit(st);
    await this.next(st);
    return this.amRun(await this.load(), false);
  }

  private async abort(): Promise<AmResult> {
    const state = this.state();
    const head = await this.headId();
    const safety = (await this.read("abort-safety"))?.trim() ?? "";
    if ((await this.read("dirtyindex")) !== undefined || (head ?? "") !== safety) {
      if ((await this.read("dirtyindex")) === undefined)
        this.err +=
          "warning: You seem to have moved HEAD since the last 'am' failure.\nNot rewinding to ORIG_HEAD\n";
      await state.remove(DIR);
      return this.result(0);
    }
    await this.rerereClear();
    const orig = await state.ref("ORIG_HEAD");
    await this.cleanIndex(head, orig ?? head);
    if (orig) await updateHead(this.refsStore, orig, this.reflogLine("am --abort"));
    await state.remove(DIR);
    return this.result(0);
  }

  /**
   * git's `clean_index(head, remote)` (`am --skip`, `am --abort`): conflicted entries reset to
   * HEAD (a two-way merge from HEAD to HEAD that leaves every other entry, staged changes and
   * deletions included, as it is), then the index moved to `remote` (a two-way merge from
   * the index's own tree, so a one-way reset with git's up-to-date and untracked checks),
   * then a merge in progress forgotten (`remove_branch_state`). A refusal prints
   * unpack-trees' error, then dies with "failed to clean index".
   */
  private async cleanIndex(head: ObjectId | undefined, remote: ObjectId | undefined) {
    const ctx = this.sequencerContext();
    await resetUnmergedToHead(ctx, head);
    if (remote) {
      const refused = await resetMerge(ctx, remote, "HEAD");
      if (refused) {
        this.err += `${refused.message.replace(/\nfatal: Could not reset index file to revision '[^\n]*'\.$/, "")}\n`;
        this.fatal("failed to clean index");
      }
    }
    for (const line of await removeBranchState(
      { commits: this.commits, refs: this.refsStore },
      this.state(),
    )) {
      this.err += `${line}\n`;
    }
  }

  private sequencerContext() {
    return {
      workingCopy: this.workingCopy,
      ...(this.worktreeAccess ? { worktree: this.worktreeAccess } : {}),
      staging: this.staging,
      blobs: this.blobs,
      trees: this.trees,
      commits: this.commits,
      refs: this.refsStore,
    };
  }
}

/** A read of `git am -i`'s "Apply?" prompt (see `AmCommand.setInteractive`). */
export interface AmInteractiveRequest {
  /** The prompt as git prints it */
  prompt: string;
  /** The commit message shown ("Commit Body is:") */
  message: string;
  /** What `git am` printed so far on standard output */
  output: string;
}

/** Answers `git am -i`'s question: the line typed, or undefined at the end of input. */
export type AmInteractiveReader = (
  request: AmInteractiveRequest,
) => string | undefined | Promise<string | undefined>;

/** The editor of `git am -i`'s `e`: the edited message, or undefined when it failed. */
export type AmMessageEditor = (
  path: string,
  message: string,
) => string | undefined | Promise<string | undefined>;

interface AmState {
  cur: number;
  last: number;
  threeway: boolean;
  quiet: boolean;
  signoff: boolean;
  utf8: boolean;
  keep: "t" | "b" | "f";
  messageId: boolean;
  scissors: string;
  /** `quoted-cr`: nowarn, warn, strip, or empty (`mailinfo.quotedCr`) */
  quotedCr: string;
  applyOpts: string[];
  /** `rebasing`: a session of `git rebase --apply` (`am --rebasing`) */
  rebasing: boolean;
  author?: { name: string; email: string; date: string };
  msg?: string;
  /** `original-commit`: the commit the current patch came from (rebasing) */
  origCommit?: ObjectId;
}

interface Fixed {
  text: string;
  changed: boolean;
}

/** `is_encoding_utf8` of `i18n.commitEncoding` (unset is UTF-8). */
function isUtf8Encoding(encoding: string | undefined): boolean {
  return encoding === undefined || /^utf-?8$/i.test(encoding);
}

/**
 * commit.c's `ensure_utf8` of a binary string: each byte that starts no valid UTF-8
 * sequence (`has_invalid_utf8`: overlong forms, surrogates and non-characters included)
 * read as Latin-1.
 */
export function ensureUtf8(text: string): Fixed {
  const max = [0x7f, 0x7ff, 0xffff, 0x10ffff];
  let out = "";
  let changed = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c0 = text.charCodeAt(i);
    if (c0 < 0x80) {
      out += text[i++];
      continue;
    }
    let c = c0;
    let bytes = 0;
    while (c & 0x40) {
      c = (c << 1) & 0xff;
      bytes++;
    }
    let valid = bytes >= 1 && bytes <= 3 && n - i - 1 >= bytes;
    if (valid) {
      let cp = (c & 0x7f) >> bytes;
      for (let k = 1; k <= bytes; k++) {
        const b = text.charCodeAt(i + k);
        cp = (cp << 6) | (b & 0x3f);
        if ((b & 0xc0) !== 0x80) valid = false;
      }
      if (
        valid &&
        (cp < (max[bytes - 1] as number) + 1 ||
          cp > (max[bytes] as number) ||
          (cp & 0x1ff800) === 0xd800 ||
          (cp & 0xfffe) === 0xfffe ||
          (cp >= 0xfdd0 && cp <= 0xfdef))
      )
        valid = false;
    }
    if (valid) {
      out += text.slice(i, i + bytes + 1);
      i += bytes + 1;
    } else {
      out += String.fromCharCode(0xc0 + (c0 >> 6), 0x80 + (c0 & 0x3f));
      changed = true;
      i++;
    }
  }
  return { text: out, changed };
}

class AmStop extends Error {
  constructor(readonly status: number) {
    super(`git am stopped (${status})`);
  }
}
