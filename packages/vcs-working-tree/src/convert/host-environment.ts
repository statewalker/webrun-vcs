/**
 * What a host tells the repository about the user's environment: where git's global and
 * system files are (`~/.gitconfig`, `$XDG_CONFIG_HOME/git/*`, `$(prefix)/etc/gitconfig`) and
 * how to read them. Opt-in: a browser passes nothing, and only the repository's own files
 * are read; a Node app passes the user's (`createNodeGitHostEnvironment` in
 * `@statewalker/vcs-utils-node`).
 */

import type { MemoryProfile } from "@statewalker/vcs-core";
import type { FilesApi, LinkStats } from "@statewalker/vcs-utils/files";

/** The user's environment, as a host provides it. */
export interface GitHostEnvironment {
  /**
   * What a pack operation may hold in memory on this host (`SMALL_HOST_MEMORY_PROFILE` for one
   * of 128 MB): every repository opened with this environment follows it, the local remotes and
   * submodules it opens too, unless opened with a `memory` of its own. Absent: git's limits.
   */
  memory?: MemoryProfile;
  /**
   * How many files a checkout, reset, merge or clone may be writing at once (default 1, as git
   * without `checkout.workers`). For a host whose storage answers slowly but takes several
   * requests: writing a small file is then mostly waiting. Files over 1 MiB and symbolic links
   * are still written alone, so what is held stays bounded. Filter drivers may be called for
   * several files at once. When a write fails, files later in the plan may already be written.
   */
  checkoutWorkers?: number;
  /** Reads a file of the host by its path (as the paths below name it); undefined when absent */
  readFile(path: string): Promise<Uint8Array | undefined>;
  /**
   * The storage holding a host path and the path inside it, for the files git writes
   * outside a repository: `git config --global` / `--system` / `--file <absolute path>`
   * (under `<file>.lock`, renamed into place). The links of the path's directories are
   * resolved (as git's `open` follows them); its last component is left for the caller,
   * which follows links there as git does. Absent (a browser): such writes are refused.
   */
  hostFilesOf?(path: string): Promise<{ files: FilesApi; path: string } | undefined>;
  /**
   * The stat of a host file (links followed), for what git records of it: the untracked
   * cache keeps the stat of `core.excludesFile`. Absent: recorded as zeros.
   */
  statFile?(path: string): Promise<LinkStats | undefined>;
  /**
   * The real path of a host path, its symbolic links followed (`realpath(3)`): the git
   * directory as git exports it to hooks (`GIT_DIR`). Absent: paths are taken as given.
   */
  realPath?(path: string): Promise<string | undefined>;
  /**
   * The operating system's name as `uname` gives it (`Linux`, `Darwin`): git's untracked
   * cache is valid only for the worktree location and system it names. Absent: no untracked
   * cache is used.
   */
  systemName?: string;
  /**
   * The process: its id and the host's name, which git writes into `gc.pid` (`<pid> <host>`)
   * while a gc runs, and whether a process of this host still runs (`kill(pid, 0)`): a
   * `gc.pid` of this host whose process is gone is taken over, as git's `lock_repo_for_gc`
   * does. Absent (a browser): `gc.pid` says `0 unknown`, and a lock younger than 12 hours is
   * always taken as held.
   */
  gcProcess?: { pid: number; hostName: string; isRunning(pid: number): boolean };
  /** `$GIT_DISABLE_UNTRACKED_CACHE` is true: the untracked cache is never used */
  disableUntrackedCache?: boolean;
  /**
   * `$GIT_FORCE_UNTRACKED_CACHE`: true writes a changed untracked cache even without
   * `core.untrackedCache=true`; false never writes one
   */
  forceUntrackedCache?: boolean;
  /** The user's home directory (`$HOME`): `~/.gitconfig`, `~/` in paths */
  home?: string;
  /** `$XDG_CONFIG_HOME` (default `<home>/.config`) */
  xdgConfigHome?: string;
  /** The system configuration file (`$(prefix)/etc/gitconfig`); not read when absent */
  systemConfig?: string;
  /**
   * The one global configuration file (`$GIT_CONFIG_GLOBAL`), read instead of
   * `$XDG_CONFIG_HOME/git/config` and `~/.gitconfig`
   */
  globalConfig?: string;
  /**
   * The variables naming the user's editor and pager as git reads them (`git var
   * GIT_EDITOR`, `GIT_PAGER`): `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `VISUAL`, `EDITOR`,
   * `TERM` (a dumb or missing terminal skips `VISUAL`), `GIT_PAGER`, `PAGER`; absent ones unset
   */
  programVariables?: Partial<
    Record<
      "GIT_EDITOR" | "GIT_SEQUENCE_EDITOR" | "VISUAL" | "EDITOR" | "TERM" | "GIT_PAGER" | "PAGER",
      string
    >
  >;
  /**
   * `$COLUMNS` as given: the width git lays columns out in (pager.c's `term_columns`, read as
   * `atoi` when positive, else 80; a terminal's own width is never asked)
   */
  columns?: string;
  /**
   * The variables of git's HTTP client that override `http.*` (http.c's `set_from_env`):
   * `GIT_HTTP_USER_AGENT`, `GIT_HTTP_MAX_RETRIES`, `GIT_HTTP_RETRY_AFTER`,
   * `GIT_HTTP_MAX_RETRY_TIME`; absent ones unset
   */
  httpVariables?: Partial<
    Record<
      | "GIT_HTTP_USER_AGENT"
      | "GIT_HTTP_MAX_RETRIES"
      | "GIT_HTTP_RETRY_AFTER"
      | "GIT_HTTP_MAX_RETRY_TIME",
      string
    >
  >;
  /**
   * The variables of git's diff and merge machinery: `GIT_EXTERNAL_DIFF` and
   * `GIT_EXTERNAL_DIFF_TRUST_EXIT_CODE` (diff.c's `external_diff`, over `diff.external` and
   * `diff.trustExitCode`), `GIT_DIFF_OPTS` (`-u<n>` / `--unified=<n>`, the context of every
   * builtin patch), `GIT_MERGE_VERBOSITY` (merge-ort's `verbosity`, over `merge.verbosity`:
   * 0 silences `git merge`'s messages); absent ones unset
   */
  diffVariables?: Partial<
    Record<
      | "GIT_EXTERNAL_DIFF"
      | "GIT_EXTERNAL_DIFF_TRUST_EXIT_CODE"
      | "GIT_DIFF_OPTS"
      | "GIT_MERGE_VERBOSITY",
      string
    >
  >;
  /**
   * The host directory git creates temporary files in (`$TMPDIR`, else `/tmp`): an external
   * diff's sides (`git-blob-XXXXXX/<name>`) are written there through {@link hostFilesOf}
   */
  tempDirectory?: string;
  /** The build's `DEFAULT_EDITOR` (default `vi`; Debian's git: `editor`) */
  defaultEditor?: string;
  /** The build's `DEFAULT_PAGER` (default `less`; Debian's git: `pager`) */
  defaultPager?: string;
  /** The system attributes file (`$(prefix)/etc/gitattributes`); not read when absent */
  systemAttributes?: string;
  /**
   * `$GIT_ATTR_SOURCE` (which `git --attr-source=<tree-ish>` sets): the tree-ish the in-tree
   * attributes files are read from, over the `attr.tree` setting
   */
  attrSource?: string;
  /**
   * git's committer variables (`GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`,
   * `GIT_COMMITTER_DATE`), as `git_committer_info` reads them ahead of `user.name`,
   * `user.email` and the clock: the identity and time of the reflog lines commands write.
   * Also the committer of the commits commands make and the tagger of their tags. `date`
   * in any form git's `parse_date` reads (`1700000000 +0000`, `@1700000000`, RFC 2822,
   * ISO 8601).
   */
  committer?: { name?: string; email?: string; date?: string };
  /**
   * git's author variables (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_AUTHOR_DATE`), as
   * `git_author_info` reads them ahead of `author.*`, `user.*` and the clock: the author of
   * the commits commands make. `date` in any form git's `parse_date` reads.
   */
  author?: { name?: string; email?: string; date?: string };
  /**
   * `$EMAIL`: the email of an identity configured nowhere else (git's `ident_default_email`,
   * read after `user.email`). git then guesses `user@host`; a portable host does not.
   */
  defaultEmail?: string;
  /**
   * `$GIT_NO_REPLACE_OBJECTS` is set (to anything): replace refs are not applied, as with
   * `core.useReplaceRefs=false` (git's `disable_replace_refs`)
   */
  noReplaceObjects?: boolean;
  /**
   * `$GIT_NO_LAZY_FETCH` as a boolean (git's `git_env_bool`, default false; git 2.45+): a
   * partial clone fetches no absent object on a read (`fetch_if_missing = 0`), and a batch
   * asked for is refused with "lazy fetching disabled; some objects may not be available"
   */
  noLazyFetch?: boolean;
  /**
   * `$GIT_NAMESPACE` as given (gitnamespaces(7)): the ref namespace a local transport's
   * in-process upload-pack and receive-pack serve, as git's spawned ones inherit the variable
   * and serve `refs/namespaces/<ns>/` (`get_git_namespace`; a bad value is their
   * `bad git namespace path` death), and the receive hooks of such a push see it. git's own
   * client commands are unaffected.
   */
  namespace?: string;
  /**
   * `$GIT_SMART_HTTP` as a boolean (git's `git_env_bool`, default true): false makes an HTTP
   * fetch ask for `info/refs` without `?service=`, so it speaks the dumb protocol (remote-curl's
   * `discover_refs`)
   */
  smartHttp?: boolean;
  /**
   * Behave as a git built with `WITH_BREAKING_CHANGES` (the changes planned for git 3.0, in
   * `Documentation/BreakingChanges.adoc`): new repositories in reftable on `main`,
   * `safe.bareRepository` defaulting to `explicit`, and the removed features (grafts,
   * `core.commentString=auto`, `.git/branches/` and `.git/remotes/`) gone. Default false: git
   * 2.5x. git has no environment variable for it (a build option); the host sets it.
   */
  breakingChanges?: boolean;
  /**
   * `$GIT_DEFAULT_HASH` as given: the object format of a repository `init` creates without
   * `--object-format` (`sha1`, `sha256`; before `init.defaultObjectFormat`). Another name makes
   * init die with "unknown hash algorithm".
   */
  defaultHash?: string;
  /**
   * `$GIT_TEMPLATE_DIR` as given: the template directory `init` (and `clone`) copies into a
   * new repository without `--template`, before `init.templateDir` (setup.c
   * `get_template_dir`); an empty value copies none
   */
  templateDir?: string;
  /**
   * `$GIT_INDEX_VERSION` as given: the version a new index is written in, before
   * `index.version` and `feature.manyFiles` (read-cache.c `get_index_format_default`; a
   * value that is not 2, 3 or 4 falls back to 3 with a warning)
   */
  indexVersion?: string;
  /**
   * `$GIT_DEFAULT_REF_FORMAT` as given: the ref storage of a new repository (`files` or
   * `reftable`), before `init.defaultRefFormat` (setup.c `repo_default_ref_format`)
   */
  defaultRefFormat?: string;
  /**
   * `$GIT_DEFAULT_OBJECT_STORAGE_FORMAT` as given (git master): the object storage of a new
   * repository (`files`, or `files://<objects directory>`), before
   * `init.defaultObjectStorageFormat` (setup.c `repository_format_configure`)
   */
  defaultObjectStorageFormat?: string;
  /**
   * `$GIT_OBJECT_STORAGE_FORMAT` as given (git master): overrides an existing repository's
   * `extensions.objectStorage` and wins over the defaults of a new one
   */
  objectStorageFormat?: string;
  /**
   * `$GIT_TEST_REFTABLE_AUTOCOMPACTION` as a boolean: false turns off the reftable stack's
   * compaction after each write (git's test knob; default true)
   */
  reftableAutoCompaction?: boolean;
  /**
   * `$GIT_PROTOCOL_FROM_USER` as a boolean (git's `git_env_bool`, default true): whether
   * transports whose `protocol.<name>.allow` is `user` may be used (false when git runs a
   * command on the user's behalf, as for submodules)
   */
  protocolFromUser?: boolean;
  /**
   * `$GIT_ALLOW_PROTOCOL`: a colon-separated list of the only transports allowed, overriding
   * every `protocol.*.allow` setting (git's `protocol_allow_list`)
   */
  allowProtocol?: string;
  /**
   * `$GIT_REPLACE_REF_BASE`: where replace refs live (default `refs/replace/`); set but empty,
   * every ref is a candidate replace ref, as in git
   */
  replaceRefBase?: string;
  /**
   * `$GIT_GRAFT_FILE`: the grafts file read in place of `info/grafts`, as given; a relative
   * path names a file in the worktree top (the git directory when bare), where git reads it
   * (see `graftFileReader` of vcs-core)
   */
  graftFile?: string;
  /**
   * `$GIT_PRINT_SHA1_ELLIPSIS` is `yes` (any case): abbreviated ids are followed by `...`
   * where git's `print_sha1_ellipsis` asks for it (checkout's "HEAD is now at <abbrev>...")
   */
  printSha1Ellipsis?: boolean;
  /**
   * `$GIT_ALTERNATE_OBJECT_DIRECTORIES` as set: the alternates a quarantined push's
   * pre-receive gets the repository's objects appended to (tmp-objdir.c's `env_append`)
   */
  alternateObjectDirectories?: string;
  /** `$GIT_NOTES_REF`: the notes ref of `git notes` and of `git log` (over `core.notesRef`) */
  notesRef?: string;
  /** `$GIT_NOTES_DISPLAY_REF`: the notes refs `git log` shows (colon-separated globs) */
  notesDisplayRef?: string;
  /** `$GIT_NOTES_REWRITE_REF`: the notes refs rewritten commits carry notes over in */
  notesRewriteRef?: string;
  /** `$GIT_NOTES_REWRITE_MODE`: how such a note combines with one there */
  notesRewriteMode?: string;
  /**
   * The global pathspec magic as set, unparsed (pathspec.c reads each with `git_env_bool`
   * when it parses a pathspec, so a bad value fails only then): `$GIT_LITERAL_PATHSPECS`,
   * `$GIT_GLOB_PATHSPECS`, `$GIT_NOGLOB_PATHSPECS` and `$GIT_ICASE_PATHSPECS`
   */
  pathspecs?: { literal?: string; glob?: string; noglob?: string; icase?: string };
  /**
   * Runs the repository's hooks (githooks(5)): the commands find a hook through the
   * repository's files (`core.hooksPath`, else `$GIT_DIR/hooks`) and hand it to this runner
   * to execute. Absent: no hook runs, as in a browser (`createNodeHookRunner` of
   * `@statewalker/vcs-utils-node` spawns them on Node).
   */
  hookRunner?: HookRunner;
  /**
   * The file system monitor git asks for the paths changed since a token (`core.fsmonitor`,
   * fsmonitor.c): a host with a watcher of its own answers here, for the hook protocol
   * (`core.fsmonitor=<program>`) or for git's builtin daemon (`core.fsmonitor=true`).
   * Absent: a hook is run through {@link hookRunner} (none: the query fails), and the
   * builtin daemon is asked through {@link openIpcPort} (none, or no daemon listening: git's
   * token `builtin:fake`, every entry checked).
   */
  fsmonitor?: FsmonitorProvider;
  /**
   * The operating system's scheduler that runs `git maintenance run --schedule=<frequency>`
   * in the background (`git maintenance start`/`stop`, builtin/gc.c's `scheduler_fn`): the
   * host writes the crontab, systemd timers, launchd plists or scheduled tasks itself.
   * Absent: no scheduler is available, as for a git that finds none (`start` dies, `stop`
   * has nothing to disable).
   */
  maintenanceScheduler?: MaintenanceScheduler;
  /**
   * Opens a byte port to a local IPC endpoint git talks to over simple-ipc: today the builtin
   * file system monitor daemon (`core.fsmonitor=true`), at `<git dir>/fsmonitor--daemon.ipc`.
   * The port speaks webrun-rpc's stream tier (`duplexOverPort` on the commands' side, one
   * stream per port); a rejection is a daemon that is not there. Absent: no daemon is ever
   * asked. `connectSocketPort` of `@statewalker/vcs-utils-node` opens a Unix socket so (the
   * Node host environment's default); a browser host may bridge a worker or a WebSocket.
   * The commands never start a daemon (git spawns `git fsmonitor--daemon start` when none
   * listens): that is the host's to do.
   */
  openIpcPort?: (request: IpcPortRequest) => Promise<MessagePort>;
  /**
   * Signs what git signs (commits now; tags and push certificates later): the commands
   * resolve what git's `sign_buffer` would run (`gpg.format`, the program, the key) and hand
   * it to this callback with the payload. Absent: every request to sign fails as git fails
   * when its signing program cannot sign (`createNodeSigner` of
   * `@statewalker/vcs-utils-node` runs gpg, gpgsm or ssh-keygen as git does; `createSshSigner`
   * of `@statewalker/vcs-commands` signs with an ssh Ed25519 key in-process).
   */
  signer?: Signer;
  /**
   * Checks what git checks (`verify-commit`, `verify-tag`, the `%G` placeholders, `log
   * --show-signature`, `merge --verify-signatures`): the commands find the signature, read
   * what git's `check_signature` reads (`gpg.format` of the signature, the program,
   * `gpg.ssh.allowedSignersFile`, `gpg.ssh.revocationFile`, the signer's date) and hand it to
   * this callback, then parse its output as git's `parse_gpg_output` / `parse_ssh_output`.
   * Absent: every check goes as git's goes when its program cannot be run
   * (`createNodeVerifier` of `@statewalker/vcs-utils-node` runs gpg, gpgsm or ssh-keygen as
   * git does; `createSshVerifier` of `@statewalker/vcs-commands` checks ssh Ed25519
   * signatures in-process).
   */
  verifier?: Verifier;
  /**
   * The process's effective user id (POSIX `geteuid`): what git compares the owner of a
   * repository with before it uses one (`safe.directory`, "detected dubious ownership").
   * Absent (a browser, Windows), or with a FilesApi whose `lstat` reports no `uid`, the
   * ownership checks pass, as on systems without file owners.
   */
  effectiveUid?: number;
  /**
   * `$SUDO_UID` as set: when {@link effectiveUid} is root, a repository owned by this user
   * counts as the user's own (git's `extract_id_from_env`)
   */
  sudoUid?: string;
  /** `$GIT_TEST_ASSUME_DIFFERENT_OWNER` is true: every repository fails the ownership check */
  assumeDifferentOwner?: boolean;
  /**
   * The configuration given on git's command line (`git -c`), as git passes it to its child
   * processes in `$GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` and then
   * `$GIT_CONFIG_PARAMETERS`, in that order; keys canonical (section and variable in lower
   * case), a value undefined for a key given without `=`. git reads it last, in scope
   * `command` (`git config --show-origin`: `command line:`), on every config read: the
   * configuration chain of a working copy, of a submodule (git's `prepare_other_repo_env`
   * keeps it) and of a repository opened for serving, and the protected configuration
   * (`safe.directory`, `safe.bareRepository`). The remote side of a local transport never
   * sees it (`local_repo_env` clears it: `Worktree.openRepository`'s `commandLineConfig:
   * false`).
   */
  commandLineConfig?: Array<{ key: string; value: string | undefined }>;
  /**
   * The command-line configuration could not be parsed (a bogus `$GIT_CONFIG_PARAMETERS` or
   * `$GIT_CONFIG_COUNT`, a missing `GIT_CONFIG_KEY_<n>`): git's lines, `error: <reason>` and
   * `fatal: unable to parse command-line config`. git dies at its first config read, so every
   * config read that includes the command line refuses with it (`CommandLineConfigError`,
   * exit 128).
   */
  commandLineConfigError?: string;
  /**
   * `$GIT_CEILING_DIRECTORIES` as set: a colon-separated list of absolute host paths
   * repository discovery does not climb to (each canonicalised with {@link realPath} until an
   * empty entry, relative entries ignored; setup.c's `canonicalize_ceiling_entry`)
   */
  ceilingDirectories?: string;
  /**
   * `$GIT_DISCOVERY_ACROSS_FILESYSTEM` is true: repository discovery climbs past a file
   * system boundary (default: it stops where the device id of the FilesApi's `lstat`
   * changes, "Stopping at filesystem boundary")
   */
  discoveryAcrossFilesystem?: boolean;
  /**
   * `$GIT_DIR` as set (`--git-dir`): the repository, a host path relative to the current
   * directory unless absolute. Discovery is skipped (setup.c's `setup_explicit_git_dir`):
   * no ownership, ceiling or `safe.bareRepository` check, as in git.
   */
  gitDir?: string;
  /** `$GIT_WORK_TREE` as set (`--work-tree`): relative to the current directory unless absolute */
  workTree?: string;
  /** `$GIT_COMMON_DIR` as set: the common git directory in place of `commondir`'s */
  commonDir?: string;
  /** `$GIT_INDEX_FILE` as set: the index in place of `<git dir>/index` */
  indexFile?: string;
  /** `$GIT_OBJECT_DIRECTORY` as set: the objects in place of `<common dir>/objects` */
  objectDirectory?: string;
  /**
   * `$GIT_IMPLICIT_WORK_TREE` as a boolean (default true): false makes an explicit `$GIT_DIR`
   * without a worktree setting bare rather than taking the current directory as its worktree
   */
  implicitWorkTree?: boolean;
  /**
   * The host directory the process started in (git's first `getcwd`), absolute. git's setup
   * stays there where it does not move to the worktree top (an explicit `$GIT_DIR` without a
   * worktree setting, a bare repository discovered from a subdirectory), and its children
   * (remote helpers: `ext::`) run there; absent, the worktree top (the git directory when bare)
   */
  currentDirectory?: string;
  /**
   * `$GIT_OPTIONAL_LOCKS` as a boolean (git's `git_env_bool`, default true; `git
   * --no-optional-locks` sets it to 0): false makes commands skip the writes they take a lock
   * for only as an optimisation, status's refresh of the index above all
   */
  optionalLocks?: boolean;
  /**
   * `$GIT_REF_PARANOIA` as a boolean (default true since git 2.36, so in 2.43 and 2.5x): a ref
   * with a bad name or naming a missing object makes gc, repack and prune die instead of
   * deleting what it would have kept. False skips such refs (git warns for the missing ones),
   * so what only they reach can be deleted.
   */
  refParanoia?: boolean;
  /**
   * The home directory of user `name`, for `~name/` in path settings (git's `getpwnam`):
   * undefined when there is no such user (git then dies "failed to expand user dir").
   * Absent, `~name/` cannot be expanded here: the ownership checks skip such a
   * `safe.directory` entry.
   */
  expandUserHome?(name: string): Promise<string | undefined>;
  /**
   * git's runtime prefix (`system_path`, `/usr` for a distribution's git): what `%(prefix)/`
   * in a path setting expands to. Absent, such a relative path names nothing.
   */
  prefix?: string;
}

/**
 * One hook to run, as git's `run_hooks_opt` starts it: the script, its arguments, what it
 * reads on stdin, the variables git sets for it, and the directory it runs in (the worktree
 * top; the git directory of a bare repository).
 *
 * @example
 * ```typescript
 * // pre-commit of `git commit`
 * { name: "pre-commit", path: ".git/hooks/pre-commit", args: [],
 *   env: { GIT_INDEX_FILE: ".git/index", GIT_EDITOR: ":", GIT_PREFIX: "" },
 *   cwd: "", stdoutToStderr: true }
 * ```
 */
export interface HookInvocation {
  /** The hook's name (`pre-commit`) */
  name: string;
  /**
   * The script as git names it, its `argv[0]`: relative to {@link cwd} (`.git/hooks/pre-commit`,
   * `hooks/pre-commit` of a relative `core.hooksPath`) or absolute
   */
  path: string;
  /** The script's absolute path on the host, where the repository's files have one */
  hostPath?: string;
  /** The arguments after the script */
  args: string[];
  /** What the hook reads on stdin; absent: nothing (git's `no_stdin`, /dev/null) */
  stdin?: Uint8Array;
  /** The variables git sets for this hook (added to the host's own) */
  env: Record<string, string>;
  /**
   * Variables removed from the host's own for this hook (git's `opt.env` entries without a
   * value: `worktree add` unsets `GIT_DIR` and `GIT_WORK_TREE` for post-checkout)
   */
  unsetEnv?: string[];
  /** The directory the hook runs in, as a path of the repository's files ("" for the root) */
  cwd: string;
  /** That directory on the host, where the repository's files have one */
  hostCwd?: string;
  /** The hook's stdout is sent to its stderr (git's default for hooks, `stdout_to_stderr`) */
  stdoutToStderr: boolean;
  /**
   * A hook the configuration defines (git 2.5x's `hook.<name>.command`): a shell command run
   * as git's `use_shell` runs it (`sh -c '<command> "$@"' '<command>' <args>...`) rather than
   * a script file; {@link path} then holds the command too
   */
  command?: string;
  /**
   * A program git runs from an argv without a shell (run-command.c with `use_shell = 0`:
   * `get_default_ssh_signing_key` runs `gpg.ssh.defaultKeyCommand` so): {@link path} is
   * `argv[0]`, run as `execvp` runs it (a word holding a `/` is a path, relative to
   * {@link cwd}; any other word is looked up in `PATH`), with {@link args} passed verbatim, no
   * `~`, variable or quote expansion. A runner that cannot start it answers an outcome with
   * {@link HookOutcome.startFailure} rather than `undefined`
   */
  argv?: boolean;
}

/** What a hook did: its exit code and what it wrote. */
export interface HookOutcome {
  /** The exit code (128 + the signal for a hook a signal killed) */
  exitCode: number;
  /** What it wrote on stdout (empty when sent to stderr) */
  stdout: Uint8Array;
  /** What it wrote on stderr (its stdout too, with `stdoutToStderr`), in order */
  stderr: Uint8Array;
  /**
   * An {@link HookInvocation.argv} program that could not be started: the reason as
   * `strerror` gives it (`No such file or directory`, `Permission denied`); git then prints
   * its own line for it (`cannot run` or `cannot exec`)
   */
  startFailure?: string;
}

/**
 * Executes hooks for the repository's commands. The commands find the hook (an executable
 * file) themselves and call {@link run}; a runner that cannot start the script answers
 * `undefined` ("no hook"), and the command goes on as without it.
 */
export interface HookRunner {
  run(invocation: HookInvocation): Promise<HookOutcome | undefined>;
  /**
   * Starts the hook and hands back the running process, its stdin and stdout piped to the
   * caller (git's `start_command` with `in = out = -1`: receive-pack talks to proc-receive
   * while it runs); undefined when the script cannot be started ("no hook"). Without it such
   * a hook is given its whole stdin at once through {@link run}.
   */
  start?(invocation: HookInvocation, options?: HookStartOptions): Promise<HookProcess | undefined>;
  /**
   * The git version whose wording and order the hooks follow where versions differ (the
   * `advice.ignoredHook` hint, reference-transaction's states); default `2.56`
   */
  compatibility?: "2.43" | "2.56";
}

/** How {@link HookRunner.start} hands back a started hook's stderr. */
export interface HookStartOptions {
  /**
   * Called with each chunk of the hook's stderr as it writes it (git's `copy_to_sideband`);
   * the outcome of `wait()` then has no stderr. A runner calls it for every chunk before
   * `wait()` resolves.
   */
  onStderr?(chunk: Uint8Array): void;
}

/** A hook running, talked to while it runs (see {@link HookRunner.start}). */
export interface HookProcess {
  /** Writes to its stdin; rejects once it closed it (it exited) */
  write(data: Uint8Array): Promise<void>;
  /** Closes its stdin */
  closeStdin(): Promise<void>;
  /** Its stdout, as it writes it */
  readonly stdout: AsyncIterable<Uint8Array>;
  /** Stops reading its stdout, closing the pipe (its later writes fail, as after git's `close`) */
  closeStdout(): void;
  /** Waits for it to exit: its exit code and stderr (`stdout` empty: read through {@link stdout}) */
  wait(): Promise<HookOutcome>;
  /** Stops it (receive-pack gave up on it: `hookTimeoutMs`); optional */
  kill?(): void;
}

/** A signature format (`gpg.format`): its default program is gpg, gpgsm or ssh-keygen. */
export type SigningFormat = "openpgp" | "x509" | "ssh";

/**
 * What git's `sign_buffer` (gpg-interface.c) would run to sign `payload`.
 *
 * - openpgp, x509: `<program> --status-fd=2 -bsau <key>`, the payload on stdin, the
 *   signature on stdout; it succeeded only when it exited 0 and its status output has a
 *   line starting `[GNUPG:] SIG_CREATED `.
 * - ssh: `<program> -Y sign -n git -f <key file> [-U] <payload file>`, the signature read
 *   from `<payload file>.sig`; a literal key (`key::<key>`, or one starting `ssh-`) is written
 *   to a temporary file first and `-U` added. With no key, the first line of
 *   {@link defaultKeyCommand}'s output names it (`get_default_ssh_signing_key`).
 */
export interface SigningRequest {
  format: SigningFormat;
  /** The bytes to sign: the object without its signature */
  payload: Uint8Array;
  /**
   * The key: `-S<keyid>`, else `user.signingKey`, else for openpgp and x509 the committer as
   * `Name <email>` (`git_committer_info(IDENT_STRICT | IDENT_NO_DATE)`); for ssh, absent
   * when {@link defaultKeyCommand} is to give it
   */
  key?: string;
  /**
   * The program: `gpg.program` / `gpg.openpgp.program`, `gpg.x509.program`,
   * `gpg.ssh.program` (the last of them set, `~/` expanded), else `gpg`, `gpgsm`,
   * `ssh-keygen`
   */
  program: string;
  /** `gpg.ssh.defaultKeyCommand`, given for ssh without a key */
  defaultKeyCommand?: string;
  /** The host directory git runs the program in (the worktree top), when it has one */
  cwd?: string;
}

/** What signing gave: the signature, or git's lines when it failed. */
export interface SigningOutcome {
  /**
   * The signature as the program wrote it (the commands strip a CR before each LF, as git
   * does); absent: signing failed
   */
  signature?: Uint8Array;
  /**
   * What git prints on the way, each message without the newline git ends it with (an
   * `error: gpg failed to sign the data:\n<status>`, `warning: gpg.ssh.defaultKeyCommand
   * failed: ...`); on a failure the command then prints its own tail
   */
  messages?: string[];
  /**
   * git died with {@link messages} (a malformed `gpg.ssh.defaultKeyCommand`): the command
   * adds no tail of its own
   */
  died?: boolean;
  /**
   * The ssh signing program's exit status when it ran and exited non-zero. git 2.43's
   * `sign_buffer_ssh` returns that status (2.44+ returns -1), which its `tag -s` takes for
   * success: the error is printed and the tag written unsigned
   */
  exitCode?: number;
}

/** Signs a payload as git's signing programs do (see {@link SigningRequest}). */
export type Signer = (request: SigningRequest) => Promise<SigningOutcome>;

/**
 * What git's `check_signature` (gpg-interface.c) would run to check `signature` over
 * `payload`.
 *
 * - openpgp, x509 (`verify_gpg_signed_buffer`): the signature in a temporary file,
 *   `<program> [--keyid-format=long] --status-fd=1 --verify <file> -` (the option for
 *   openpgp only), the payload on stdin.
 * - ssh (`verify_ssh_signed_buffer`): the signature in a temporary file, `<program> -Y
 *   find-principals -f <allowedSignersFile> -s <file> <verify-time>`, then for each principal
 *   found `<program> -Y verify -n git -f <allowedSignersFile> -I <principal> -s <file>
 *   <verify-time> [-r <revocationFile>]` (payload on stdin) until one is good; none found:
 *   `<program> -Y check-novalidate -n git -s <file> <verify-time>`. `<verify-time>` is
 *   `-Overify-time=<local %Y%m%d%H%M%S of verifyTime>`, an empty argument without a time.
 */
export interface VerificationRequest {
  format: SigningFormat;
  /** The signed bytes: the object without its signature */
  payload: Uint8Array;
  /** The signature as stored (armored) */
  signature: Uint8Array;
  /** The program: as for {@link SigningRequest.program} */
  program: string;
  /** ssh: `gpg.ssh.allowedSignersFile` (`~/` expanded); the commands never ask without it */
  allowedSignersFile?: string;
  /** ssh: `gpg.ssh.revocationFile` (`~/` expanded) */
  revocationFile?: string;
  /**
   * ssh: the date of the payload's committer (or tagger), seconds since the epoch: keys are
   * checked as valid then (`valid-after`, `valid-before`); absent when it has none
   */
  verifyTime?: number;
  /** The host directory git runs the program in (the worktree top), when it has one */
  cwd?: string;
}

/**
 * What a check gave, as git's `verify_*_signed_buffer` leaves it: the program's output, which
 * the commands parse (`parse_gpg_output`: `[GNUPG:]` status lines; `parse_ssh_output`: the
 * first line of {@link output}).
 */
export interface VerificationOutcome {
  /**
   * The check failed as the program saw it: gpg exited non-zero or printed neither
   * `GOODSIG` nor `EXPKEYSIG` on a line of its own; ssh found no principal or no good
   * verification (git's non-zero return)
   */
  failed: boolean;
  /**
   * What `verify-commit` prints (git's `sigc->output`): gpg's stderr; for ssh the last
   * ssh-keygen's stdout and stderr (blank lines squeezed) and find-principals' stderr.
   * Absent: nothing to show (git's NULL)
   */
  output?: string;
  /**
   * What `--raw` prints (git's `sigc->gpg_status`): gpg's status output (stdout); for ssh
   * {@link output}
   */
  status?: string;
  /**
   * What git printed itself on the way (`error: cannot run gpg: ...`, `warning: ssh signing
   * revocation file configured but not found: ...`), each without its newline
   */
  messages?: string[];
}

/**
 * Checks a signature as git's verification programs do (see {@link VerificationRequest}).
 * Its `compatibility` names the git version whose rules the commands follow where versions
 * differ (default `2.56`): git 2.43's `check_signature` takes only `G` for good, 2.5x also
 * `Y` (a good signature by a key that has expired since).
 */
export type Verifier = ((request: VerificationRequest) => Promise<VerificationOutcome>) & {
  compatibility?: "2.43" | "2.56";
};

const join = (dir: string, name: string) =>
  dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;

/**
 * A path from the configuration as git's `interpolate_path` reads it: `~/x` in the home
 * directory, others as they are. Undefined for `~/x` without a home, and for `~user/x`.
 */
export function expandUserPath(
  path: string,
  environment: GitHostEnvironment | undefined,
): string | undefined {
  if (path === "~" || path.startsWith("~/")) {
    if (!environment?.home) return undefined;
    return path === "~" ? environment.home : join(environment.home, path.slice(2));
  }
  if (path.startsWith("~")) return undefined;
  return path;
}

/** git's `xdg_config_home(name)`: `$XDG_CONFIG_HOME/git/<name>` or `~/.config/git/<name>`. */
export function xdgConfigPath(
  environment: GitHostEnvironment | undefined,
  name: string,
): string | undefined {
  if (environment?.xdgConfigHome) return join(join(environment.xdgConfigHome, "git"), name);
  if (environment?.home) return join(join(join(environment.home, ".config"), "git"), name);
  return undefined;
}

/**
 * `environment` as git's `local_repo_env` leaves it for the remote side of a local transport
 * (`git-upload-pack '<path>'`, `git-receive-pack '<path>'` started by `connect.c`): without
 * the command-line configuration ({@link GitHostEnvironment.commandLineConfig} and its
 * error), everything else kept. Undefined stays undefined.
 *
 * @example
 * ```typescript
 * const remote = withoutCommandLineConfig(environment); // `git -c x.y=1 push ../r`: r sees no x.y
 * ```
 */
export function withoutCommandLineConfig<T extends GitHostEnvironment | undefined>(
  environment: T,
): T {
  if (!environment) return environment;
  if (
    environment.commandLineConfig === undefined &&
    environment.commandLineConfigError === undefined
  ) {
    return environment;
  }
  const proto = Object.getPrototypeOf(environment);
  if (proto === Object.prototype || proto === null) {
    const { commandLineConfig: _c, commandLineConfigError: _e, ...rest } = environment;
    return rest as T;
  }
  // a class instance: its methods stay reachable through the prototype chain
  return Object.create(environment, {
    commandLineConfig: { value: undefined, enumerable: true },
    commandLineConfigError: { value: undefined, enumerable: true },
  }) as T;
}

/** What {@link GitHostEnvironment.openIpcPort} is asked to open. */
export interface IpcPortRequest {
  /** The service behind the endpoint (git's simple-ipc users: the fsmonitor daemon) */
  service: "fsmonitor--daemon";
  /**
   * The endpoint's host path (`<git dir>/fsmonitor--daemon.ipc`, git's
   * `fsmonitor_ipc__get_default_path`; a host on a remote file system may redirect it as
   * git's `fsmonitor.socketDir` does)
   */
  path: string;
}

/** A question to the file system monitor: what changed since `token`. */
export interface FsmonitorQuery {
  /** `hook`: `core.fsmonitor` names a program; `ipc`: `core.fsmonitor=true` (the daemon) */
  mode: "hook" | "ipc";
  /** The program `core.fsmonitor` names (hook mode), run by git through the shell */
  command?: string;
  /** The hook protocol version asked (hook mode): its first argument */
  version?: 1 | 2;
  /** The token the changes are asked since (the hook's second argument) */
  token: string;
}

/**
 * The monitor's answer, as the hook prints it: exit code 0 for success, stdout the protocol's
 * bytes (version 2 and the daemon: the new token, a NUL, then the changed paths, each ended
 * by a NUL, a directory with a trailing `/`, or `/` alone for "everything may have changed";
 * version 1: the paths alone).
 */
export interface FsmonitorAnswer {
  exitCode: number;
  stdout: Uint8Array;
}

/** A host's file system monitor (see {@link GitHostEnvironment.fsmonitor}). */
export interface FsmonitorProvider {
  /** Asks the monitor; undefined (or a throw) is a failed query: git checks every entry */
  query(query: FsmonitorQuery): Promise<FsmonitorAnswer | undefined>;
}

/**
 * git's background schedulers by the names it prints (`<name> scheduler is not available`):
 * cron, systemd timers, launchd and the Windows Task Scheduler.
 */
export type MaintenanceSchedulerName = "crontab" | "systemctl" | "launchctl" | "schtasks";

/** `git maintenance run --schedule=<frequency>`'s frequencies, in git's order. */
export type MaintenanceFrequency = "hourly" | "daily" | "weekly";

/**
 * One scheduler's update (git's `update_schedule(run_maintenance, fd)`): enable the
 * background runs of every registered repository, or remove them.
 */
export interface MaintenanceScheduleRequest {
  scheduler: MaintenanceSchedulerName;
  /** true: schedule the runs (`start`); false: remove them (`start` with another scheduler, `stop`) */
  enable: boolean;
  /** The runs git schedules: hourly, daily and weekly */
  frequencies: readonly MaintenanceFrequency[];
  /**
   * What git schedules for a frequency, as the arguments after `git` (git puts
   * `"<exec-path>/git" --exec-path=<exec-path>` before them): 2.5x's
   * `-c credential.interactive=false -c core.askPass=true for-each-repo --keep-going
   * --config=maintenance.repo maintenance run --schedule=<frequency>`, 2.43's without the
   * `-c` pairs and `--keep-going`
   */
  command(frequency: MaintenanceFrequency): string[];
  /** The minute past the hour git runs them at (`get_random_minute`, 0 to 59) */
  minute: number;
}

/**
 * The host side of `git maintenance start`/`stop`: which schedulers it can drive and the
 * update of one. An update that fails returns `false` (or `{ ok: false }` with git's
 * `error:` lines to print, such as `error: failed to run 'crontab'; your system might not
 * support 'cron'`); `start` then dies with `fatal: failed to set up maintenance schedule`.
 *
 * @example
 * ```typescript
 * const maintenanceScheduler: MaintenanceScheduler = {
 *   isAvailable: (name) => name === "crontab",
 *   async updateSchedule(request) {
 *     await writeCrontab(request.enable ? request.frequencies.map((f) => request.command(f)) : []);
 *   },
 * };
 * ```
 */
export interface MaintenanceScheduler {
  isAvailable(scheduler: MaintenanceSchedulerName): boolean | Promise<boolean>;
  updateSchedule(
    request: MaintenanceScheduleRequest,
  ): MaintenanceScheduleOutcome | Promise<MaintenanceScheduleOutcome>;
}

/**
 * What a scheduler update answers: `undefined` or `true` for success, `false` for a failure,
 * or `{ ok, errors }` with the `error:` lines git would print.
 */
export type MaintenanceScheduleOutcome = boolean | { ok: boolean; errors?: string[] } | undefined;
