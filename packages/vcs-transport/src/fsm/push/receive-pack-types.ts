/**
 * Server-side push (receive-pack) hooks and settings.
 */

import type { RepositoryFacade } from "../../api/repository-facade.js";
import type { ReceivedObjectsFsck } from "../../fetch-client/fetch-checks.js";
import type { PushCertNonceStatus } from "../../protocol/push-cert.js";
import type { ProcReceiveProcess } from "./proc-receive.js";
import type { PushCommandType } from "./types.js";

/** A push command as receive-pack's hooks see it. */
export interface ReceiveCommand {
  /** Full ref name */
  readonly refName: string;
  /** The value the client expects the ref to have (zero id: absent) */
  readonly oldOid: string;
  /** The value to set (zero id: delete) */
  readonly newOid: string;
  /** Create, update or delete */
  readonly type: PushCommandType;
  /**
   * post-receive only: the ref the client pushed, when this entry is a rewrite the
   * proc-receive hook reported for it (`refName` and the ids are then the report's)
   */
  readonly pushedRef?: string;
  /** post-receive only: the rewrite's position among its command's reports (0 for the first) */
  readonly report?: number;
}

/** The smart-HTTP request a push came in (handed to the hooks by the HTTP handlers). */
export interface ReceivePackRequestInfo {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
}

/** What receive-pack's hooks are told about the push. */
export interface ReceivePackHookContext {
  /** The capabilities the client asked for */
  readonly capabilities: ReadonlySet<string>;
  /** The push options (`git push -o`) */
  readonly pushOptions: readonly string[];
  /** The client's shallow commits (`shallow` lines) */
  readonly shallow: readonly string[];
  /** The HTTP request, for pushes over smart HTTP */
  readonly request?: ReceivePackRequestInfo;
  /** The repository path of the HTTP request */
  readonly repoPath?: string;
  /**
   * The authenticated user of an HTTP push (git's http-backend `REMOTE_USER`, which its
   * hooks inherit), if the server knows one
   */
  readonly remoteUser?: string;
  /** The client's address of an HTTP push (http-backend's `REMOTE_ADDR`), if known */
  readonly remoteAddr?: string;
  /**
   * The ref namespace the push is served in, as given (`GIT_NAMESPACE`, not its
   * `refs/namespaces/...` prefix), undefined without one: git's receive-pack runs with the
   * variable set (inherited, or `git --namespace` setting it), so every hook it runs sees it
   */
  readonly namespace?: string;
  /**
   * The repository as the push sees it, as git gives hooks `GIT_QUARANTINE_PATH` and the
   * quarantine as an alternate object directory: from the import of the pack until its objects
   * are published (pre-receive, update), it reads the quarantined objects, then the
   * repository's; otherwise (authorize, post-receive) it is the repository itself.
   */
  readonly repository: RepositoryFacade;
  /**
   * The quarantine directory of the push in the repository's storage (`RepositoryQuarantine.path`)
   * while its objects are quarantined (pre-receive; update too unless the objects are published
   * before it, as git's receive-pack does), undefined otherwise or where the repository keeps
   * no quarantine in files. git hands it to the pre-receive hook as `GIT_QUARANTINE_PATH`, its
   * `GIT_OBJECT_DIRECTORY`, with the repository's objects as an alternate.
   */
  readonly quarantinePath?: string;
  /**
   * Shows `text` to the pushing user as it is (side-band channel 2, as git relays a hook's
   * output: no newline added, an unfinished line runs on into the next text; nothing without
   * side-band).
   */
  message(text: string): Promise<void>;
  /**
   * The push certificate of a signed push (`git push --signed`), undefined for a push without
   * one. The first call stores the certificate as a blob in the repository and checks its
   * signature and nonce (receive-pack's `prepare_push_cert_sha1`, which git runs for the first
   * hook that exists among pre-receive, post-receive and proc-receive); later calls give the
   * same answer. See {@link pushCertificateEnv} for git's hook variables.
   */
  pushCertificate?(): Promise<ReceivedPushCertificate | undefined>;
}

/** A signature check of a push certificate (git's `struct signature_check`). */
export interface PushCertSignatureCheck {
  /** `GIT_PUSH_CERT_STATUS`: git's `%G?` letter (`G`, `B`, `U`, `X`, `Y`, `R`, `E`, `N`) */
  result: string;
  /** `GIT_PUSH_CERT_SIGNER` */
  signer?: string;
  /** `GIT_PUSH_CERT_KEY` */
  key?: string;
}

/** A push certificate as receive-pack hands it to its hooks. */
export interface ReceivedPushCertificate {
  /** The certificate as sent: the signed text and its signature */
  readonly certificate: string;
  /** `GIT_PUSH_CERT`: the blob it is stored as (undefined: it could not be stored) */
  readonly id?: string;
  /** The signature check (`GIT_PUSH_CERT_SIGNER`, `_KEY`, `_STATUS`) */
  readonly signature: PushCertSignatureCheck;
  /** `GIT_PUSH_CERT_NONCE`: the nonce advertised (undefined: none, no `receive.certNonceSeed`) */
  readonly nonce?: string;
  /** `GIT_PUSH_CERT_NONCE_STATUS` (told only with a nonce) */
  readonly nonceStatus: PushCertNonceStatus;
  /** `GIT_PUSH_CERT_NONCE_SLOP` (status `SLOP` only) */
  readonly nonceSlop?: number;
}

/**
 * git's push certificate variables of a hook (receive-pack's `prepare_push_cert_sha1`):
 * `GIT_PUSH_CERT`, `GIT_PUSH_CERT_SIGNER`, `GIT_PUSH_CERT_KEY`, `GIT_PUSH_CERT_STATUS`, and with a
 * nonce `GIT_PUSH_CERT_NONCE`, `GIT_PUSH_CERT_NONCE_STATUS` (and `GIT_PUSH_CERT_NONCE_SLOP`);
 * none without a stored certificate.
 */
export function pushCertificateEnv(
  cert: ReceivedPushCertificate | undefined,
): Record<string, string> {
  if (!cert?.id) return {};
  const env: Record<string, string> = {
    GIT_PUSH_CERT: cert.id,
    GIT_PUSH_CERT_SIGNER: cert.signature.signer ?? "",
    GIT_PUSH_CERT_KEY: cert.signature.key ?? "",
    GIT_PUSH_CERT_STATUS: cert.signature.result,
  };
  if (cert.nonce !== undefined) {
    env.GIT_PUSH_CERT_NONCE = cert.nonce;
    env.GIT_PUSH_CERT_NONCE_STATUS = cert.nonceStatus;
    if (cert.nonceStatus === "SLOP") env.GIT_PUSH_CERT_NONCE_SLOP = String(cert.nonceSlop ?? 0);
  }
  return env;
}

/**
 * receive-pack's push certificates (`ReceivePackConfig.pushCertificates`): the `push-cert`
 * capability with its nonce, and the signature check of a certificate received.
 */
export interface PushCertSettings {
  /**
   * `receive.certNonceSeed`: advertise `push-cert=<nonce>` (signed pushes); undefined: no
   * `push-cert` (a certificate sent anyway reads `UNSOLICITED`)
   */
  nonceSeed?: string;
  /** `receive.certNonceSlop` in seconds (0, the default: none) */
  nonceSlop?: number;
  /** The directory the nonce is computed for (git's receive-pack argument; default `.`) */
  serviceDir?: string;
  /**
   * Checks the signature over the signed text (git's `check_signature` with the repository's
   * `gpg.*`); absent: `N` (git when its program cannot run)
   */
  verify?(payload: Uint8Array, signature: Uint8Array): Promise<PushCertSignatureCheck>;
  /** The clock in seconds (default `Date.now()`) */
  now?(): number;
}

/** A hook's answer for a set of commands. */
export interface HookResult {
  /** false: refused */
  ok: boolean;
  /** Why (authorize: the report's reason; other hooks: shown to the user) */
  message?: string;
  /** Refuse only these refs; the others go on (absent: all) */
  rejectedRefs?: string[];
}

/**
 * A hook's verdict: nothing or `true` accepts; `false` refuses; a string refuses with that
 * message; a {@link HookResult} says which refs.
 */
export type HookVerdict = undefined | boolean | string | HookResult;

/**
 * receive-pack's hooks, as git's (`pre-receive`, `update`, `post-receive`) plus an
 * authorization hook that runs before the pack is read.
 *
 * @example
 * ```ts
 * const hooks: ReceivePackHooks = {
 *   authorize: (commands, ctx) =>
 *     ctx.request?.headers.authorization === "Bearer secret" ? true : "permission denied",
 *   update: (refName) => (refName === "refs/heads/locked" ? "branch is locked" : undefined),
 *   postReceive: (commands) => notifyCi(commands),
 * };
 * ```
 */
export interface ReceivePackHooks {
  /**
   * Decides on the commands before any pack byte is read. Refusing the whole push answers
   * HTTP 403 over smart HTTP (the body is not read) and `ng <ref> <message>` for every
   * command elsewhere; refusing some refs answers `ng` for those. A push whose every command
   * needing the pack is refused does not store the pack.
   */
  authorize?(
    commands: readonly ReceiveCommand[],
    ctx: ReceivePackHookContext,
  ): HookVerdict | Promise<HookVerdict>;
  /**
   * git's pre-receive: once the pack is in and connected, before any ref moves. Refusing
   * answers `ng <ref> pre-receive hook declined` (the message goes to the user).
   */
  preReceive?(
    commands: readonly ReceiveCommand[],
    ctx: ReceivePackHookContext,
  ): HookVerdict | Promise<HookVerdict>;
  /**
   * git's update hook, once per ref about to move: refusing answers `ng <ref> hook declined`
   * for that ref only (all of them in an atomic push).
   */
  update?(
    refName: string,
    oldOid: string,
    newOid: string,
    ctx: ReceivePackHookContext,
  ): HookVerdict | Promise<HookVerdict>;
  /**
   * git's post-receive: the commands whose refs moved, after the report went to the client.
   * Detached: it cannot change the outcome, and what it throws is logged.
   */
  postReceive?(commands: readonly ReceiveCommand[], ctx: ReceivePackHookContext): unknown;
  /**
   * git's proc-receive hook, started for the commands `receive.procReceiveRefs` matches
   * (`ReceivePackConfig.procReceiveRefs`): the running hook receive-pack talks to over git's
   * proc-receive protocol, or undefined when there is none (git's "cannot find hook
   * 'proc-receive'", and those commands fail). Its stderr goes to the user (`ctx.message`)
   * before `wait()` resolves.
   */
  procReceive?(
    ctx: ReceivePackHookContext,
  ): ProcReceiveProcess | undefined | Promise<ProcReceiveProcess | undefined>;
  /**
   * git master's receive-report hook (not in git 2.56): handed the whole report as pkt-lines
   * (`unpack <status>`, an `ok`/`ng` line per command, report-status-v2's options, a flush)
   * once every ref is updated, before the client gets it. Bytes returned replace the report
   * (written to the client as they are); undefined keeps it; `false` or a throw is the hook
   * failing: every command is reported `ng <ref> receive-report hook failed` (git's
   * `override_cmds_error`) and post-receive sees none. Refs already updated stay updated.
   * Runs only when the client asked for a report (`report-status`).
   */
  receiveReport?(
    report: Uint8Array,
    ctx: ReceivePackHookContext,
  ): Uint8Array | false | undefined | Promise<Uint8Array | false | undefined>;
  /**
   * Called for every refused command before the report is written, with the reason receive-pack
   * gives (`hook declined`, `non-fast-forward`, ...): a string returned replaces the reason the
   * client sees (JGit's `ReceiveCommandErrorHandler`); undefined keeps it. A throw is logged.
   */
  commandError?(
    command: ReceiveCommand,
    reason: string,
    ctx: ReceivePackHookContext,
  ): string | undefined | Promise<string | undefined>;
  /**
   * Called when the pushed pack cannot be stored (corrupt, refused by `receive.fsckObjects`,
   * over `receive.maxInputSize`), with the unpack status git reports (`index-pack abnormal
   * exit`, ...) and the error: a string returned replaces the status the client sees after
   * `unpack ` (JGit's `UnpackErrorHandler`); undefined keeps it. A throw is logged.
   */
  unpackError?(
    status: string,
    error: unknown,
    ctx: ReceivePackHookContext,
  ): string | undefined | Promise<string | undefined>;
}

/** A logger for receive-pack (hook failures after the report). */
export interface ReceivePackLogger {
  error(message: string, error?: unknown): void;
  /** Something the operator should know that is not a failure (default: console.warn) */
  warn?(message: string): void;
}

/** The push certificate settings of the options (receive-pack's `pushCertificates`). */
export function pushCertificatesOf(options: {
  certNonceSeed?: string;
  certNonceSlop?: number;
  pushCertificates?: PushCertSettings;
}): { pushCertificates?: PushCertSettings } {
  const settings: PushCertSettings = {
    ...options.pushCertificates,
    ...(options.certNonceSeed !== undefined ? { nonceSeed: options.certNonceSeed } : {}),
    ...(options.certNonceSlop !== undefined ? { nonceSlop: options.certNonceSlop } : {}),
  };
  return Object.keys(settings).length > 0 ? { pushCertificates: settings } : {};
}

/** Default most commands one push may carry. */
export const DEFAULT_MAX_PUSH_COMMANDS = 65536;

/** Default keep-alive interval (git's `receive.keepAlive`, seconds there). */
export const DEFAULT_RECEIVE_KEEP_ALIVE_MS = 5000;

/**
 * Default write timeout of a receive-pack answer: a client that takes nothing for this long
 * (a full pipe or socket) ends the run, so it cannot hold the push (and its quarantine) forever.
 */
export const DEFAULT_RECEIVE_PACK_WRITE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * What receive-pack does with a push to a branch checked out in a non-bare worktree, or a
 * delete of the current branch (git's `receive.denyCurrentBranch`, `receive.denyDeleteCurrent`):
 * `"refuse"` (true), `"ignore"` (false), `"warn"` (accept with a warning), `"updateInstead"`
 * (denyCurrentBranch only: the worktree is updated to the pushed commit when it is clean,
 * through `ReceivePackConfig.updateWorktree`; a delete is refused), and `"unconfigured"`:
 * refuse with git's advice on the setting, as git does when it is not set.
 */
export type ReceiveDenyAction = "unconfigured" | "ignore" | "warn" | "refuse" | "updateInstead";

/**
 * receive-pack settings (`ProcessConfiguration.receivePack`). The ref policies
 * `allowDeletes`, `allowNonFastForward`, `denyCurrentBranch` and `currentBranch` are
 * `ProcessConfiguration` fields.
 */
export interface ReceivePackConfig {
  /** The hooks */
  hooks?: ReceivePackHooks;
  /** Signed pushes: `receive.certNonceSeed`, `receive.certNonceSlop`, the signature check */
  pushCertificates?: PushCertSettings;
  /**
   * Most commands in one push; more is a protocol error (HTTP 400 over smart HTTP).
   * Default {@link DEFAULT_MAX_PUSH_COMMANDS}.
   */
  maxCommands?: number;
  /**
   * Side-band keep-alive interval (ms) once the pack is read, while the push is checked and
   * applied (git's `receive.keepAlive`, default 5 s; 0: none).
   */
  keepAliveMs?: number;
  /**
   * git's `receive.maxInputSize` in bytes: a pack larger than this is refused as git's
   * index-pack and unpack-objects refuse it (`fatal: pack exceeds maximum allowed size` on the
   * progress channel, the unpack status `index-pack abnormal exit` or `unpack-objects abnormal
   * exit` by {@link unpackLimit}, every command `unpacker error`), nothing of it stored.
   * Absent, 0 or negative: no limit.
   */
  maxInputSize?: number;
  /**
   * Largest object a pushed pack may hold, in bytes (JGit's `ReceivePack.setMaxObjectSizeLimit`;
   * git has no such setting, so no git config key sets it): an entry whose header declares more,
   * a delta whose result would be more, or a repository object over it needed as a thin pack's
   * base refuses the pack. As git reports its child's death, the unpack status is
   * `index-pack abnormal exit` or `unpack-objects abnormal exit` by {@link unpackLimit}, every
   * command `unpacker error`, nothing of the pack kept; no line goes to the progress channel
   * (git has none to give). Absent: the import's own limit (1 GiB).
   */
  maxObjectSize?: number;
  /**
   * git's `receive.unpackLimit` (else `transfer.unpackLimit`; see
   * `ServerConfigSettings.unpackLimit`): a pushed pack of at least this many objects is kept
   * as a pack (index-pack), a smaller one unpacked into loose objects (unpack-objects); 0 keeps
   * every pack. It also names the child receive-pack reports when it refuses a pack. Default
   * 100 for the messages; the store's own choice (100 for the files backend) for the pack.
   */
  unpackLimit?: number;
  /**
   * Runs once a push is done, after post-receive (git's `receive.autogc` auto maintenance and
   * `receive.updateServerInfo`), for every push that sent commands; with
   * awaited before receive-pack ends and the side-band closes (its `ctx.message` text reaching
   * the client), whether post-receive is relayed or detached. What it throws is logged.
   */
  afterPush?: (ctx: ReceivePackHookContext) => unknown;
  /**
   * A hook (`authorize`, `preReceive`, `update`) still running after this long (ms) counts as
   * failed: logged, and its commands refused as when it throws ("authorization failed",
   * "pre-receive hook declined", "hook declined"). Default: none. `postReceive` is detached
   * and never timed.
   */
  hookTimeoutMs?: number;
  /** Whether the repository has no working tree (default: the facade's `isBare()`, else true) */
  bare?: boolean;
  /**
   * Refuse deleting the branch HEAD names, "deletion of the current branch prohibited"
   * (git's `receive.denyDeleteCurrent`, default true).
   */
  denyDeleteCurrent?: boolean | ReceiveDenyAction;
  /**
   * The branches (`refs/heads/x`) the HEAD of a non-bare worktree uses, the repository's
   * own and its linked worktrees' (git's `find_shared_symref` over `get_worktrees`, a
   * worktree being rebased or bisected on a branch included). An update or delete of one is
   * what `denyCurrentBranch` rules on, and a delete of one what `denyDeleteCurrent` rules
   * on. Absent: the branch HEAD names when the repository is not bare.
   */
  checkedOutBranches?: readonly string[];
  /**
   * `denyCurrentBranch: "updateInstead"`: brings the worktree that has `ref` checked out to
   * `newOid` (git's `update_worktree`: refused while it has unstaged or staged changes, else
   * `read-tree -u -m`), run after the update hook and before the ref is updated. Resolves to
   * the refusal reason ("Working directory has unstaged changes"), undefined when done.
   * Absent: such an update is refused. `context` is the push's hook context (the variables
   * git's push-to-checkout hook inherits: `REMOTE_USER`, ...).
   */
  updateWorktree?: (
    ref: string,
    newOid: string,
    context?: ReceivePackHookContext,
  ) => Promise<string | undefined>;
  /**
   * Accept pushes from a shallow client whose history ends at its shallow commits (git's
   * `receive.shallowUpdate`, default false: "shallow update not allowed"). Needs the facade's
   * `updateShallow`.
   */
  shallowUpdate?: boolean;
  /**
   * How an atomic push treats refusals found before its ref transaction. By default (false),
   * as git's receive-pack: a command refused by the connectivity check ("missing necessary
   * objects"), the shallow check or `authorize` keeps its own error and the other
   * commands are still applied, together, in one transaction. A `preReceive` verdict that
   * refuses some refs by name (`rejectedRefs`, which git's whole-push pre-receive cannot do)
   * counts as an `update` hook refusal. A refusal inside the transaction
   * (git's `update()`: ref name, checked-out branch, deletes, non-fast-forward, the `update`
   * hook) fails every command ("atomic push failure"), and so does a ref that moved meanwhile
   * ("atomic transaction failed"). True: all or nothing, any refused command fails the others
   * with "atomic push failure" (not a git setting).
   */
  strictAtomic?: boolean;
  /** The HTTP request (for the hooks) */
  request?: ReceivePackRequestInfo;
  /** The repository path (for the hooks) */
  repoPath?: string;
  /** The authenticated user of an HTTP push (for the hooks: `REMOTE_USER`) */
  remoteUser?: string;
  /** The client's address of an HTTP push (for the hooks: `REMOTE_ADDR`) */
  remoteAddr?: string;
  /** The ref namespace served, as given (for the hooks: `GIT_NAMESPACE`) */
  namespaceName?: string;
  /** Logs hook failures that cannot reach the client */
  logger?: ReceivePackLogger;

  // Driver integration (set by the HTTP and duplex handlers)

  /**
   * "fatal": a push `authorize` refuses as a whole ends the run with
   * `HandlerOutput.authorizationDenied` set (the HTTP handlers answer 403) instead of a report.
   */
  authorizeFailure?: "report" | "fatal";
  /**
   * Read and discard a pack nothing will use (every command needing it refused before it was
   * read): the client blocks (a pipe) or is cut off (HTTP) until its pack is taken.
   */
  drainRefusedPack?: boolean;
  /**
   * Drops the rest of the client's input, raw (with `drainRefusedPack`). A driver whose input
   * ends with the pack (an HTTP body) gives it; otherwise the pack is parsed to find its end.
   */
  discardPack?: () => Promise<void>;
  /** Called once the commands are read and authorized, before the pack is read */
  onAuthorized?: () => void;
  /**
   * Takes the post-receive task, to run once the report reached the client (the driver closes
   * its stream first). Absent: the task starts on its own, detached.
   */
  afterReport?: (task: () => Promise<void>) => void;
  /**
   * Run post-receive as git's receive-pack does: after the report, before the side-band's
   * closing flush, awaited, its messages relayed to the client (`remote: ` lines). Default
   * false: detached, once the report is out (see {@link afterReport}).
   */
  relayPostReceive?: boolean;
  /**
   * A push that is not atomic updates its refs in two batches, the deletions then the rest,
   * each ref refused on its own (git 2.5x's execute_commands_non_atomic, one transaction per
   * phase with REF_TRANSACTION_ALLOW_FAILURE, as its reference-transaction hook sees them);
   * default false: one batch per ref (git 2.43)
   */
  batchNonAtomic?: boolean;
  /**
   * A push that is not atomic updates each ref right after its checks and update hook pass
   * (git 2.43's execute_commands_non_atomic: `update()` runs the hook, then the ref's own
   * transaction), rather than once every command is checked. Ignored for shallow pushes.
   */
  interleaveUpdateHook?: boolean;
  /**
   * The pushed objects are published once pre-receive passed while a command is still open,
   * before each command is checked (git's execute_commands migrates its quarantine there):
   * a command refused by the checks or the update hook, even on an atomic push, leaves them
   * in the repository. Default false: published only when a ref is updated.
   */
  publishBeforeUpdate?: boolean;
  /**
   * pre-receive is given every command of the push, those already refused (a hidden ref, missing
   * objects) included, and runs even when all are refused, as git's receive-pack runs it
   * (`run_receive_hook` with `skip_broken` 0). Default false: only the open commands, and no
   * pre-receive when none is open.
   */
  preReceiveSeesRefused?: boolean;
  /**
   * git's `receive.procReceiveRefs` values, in order (`[<modifiers>:]<prefix>`; see
   * `parseProcReceiveRef`): the commands they match are handed to the proc-receive hook
   * (`ReceivePackHooks.procReceive`) instead of being updated by receive-pack
   */
  procReceiveRefs?: readonly string[];
  /**
   * `receive.fsckObjects` (else `transfer.fsckObjects`): the fsck of one push's objects, made
   * anew for each push (it keeps the `.gitmodules` blobs it found), or undefined when the
   * push is not checked (vcs-commands' `receiveFsckOf` reads git's settings). With it every
   * received object is checked before anything sees it, as git's receive-pack has
   * unpack-objects or index-pack run `--strict`: their messages go to the client's progress
   * channel, and a refused pack is discarded with the unpack status `unpack-objects abnormal
   * exit` (a pack the store unpacked) or `index-pack abnormal exit` (one it kept), every
   * command `unpacker error`.
   */
  fsckObjects?: () => ReceivedObjectsFsck | undefined | Promise<ReceivedObjectsFsck | undefined>;
  /**
   * What receive-pack prints as it dies on a setting it cannot read (see
   * `ServerConfigSettings.receivePackConfigError`): it dies before the advertisement, the
   * text as `output.error`, as git's receive_pack_config dies
   */
  configError?: string;
}
