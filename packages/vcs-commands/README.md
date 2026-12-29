# @statewalker/vcs-commands

High-level Git commands (add, commit, checkout, merge, rebase, stash, fetch, push, clone, ...) over a `WorkingCopy`. A `Git` facade wraps a `WorkingCopy` from `@statewalker/vcs-working-tree` and creates command objects. You configure a command with chainable setters and run it once with `call()`.

## Why a command layer sits on top of the working copy

`@statewalker/vcs-core` and `@statewalker/vcs-working-tree` give you objects, refs, an index and a worktree. A Git operation such as "commit" or "merge" touches all of them in a fixed order: resolve HEAD, write a tree from the index, store a commit, move a branch, update the index and the files. This package holds those multi-step workflows so applications do not re-implement them.

Commands talk only to the `WorkingCopy` interfaces (history, checkout/staging, worktree) and to web APIs (Web Streams, Web Crypto, `fetch`, `MessagePort`). The same command code runs over memory, file, KV or SQL storage, in the browser, Node or a worker. Whatever git would hand to the operating system goes through a callback of the host:

- hooks, credential helpers, the editor and other programs: `hookRunner` on the `GitHostEnvironment`;
- signing and signature checks: `signer` and `verifier`;
- an fsmonitor hook or daemon: `fsmonitor` and `openIpcPort`;
- clean/smudge filters, textconv and merge drivers: registered on the working copy (`filterDrivers`/`installContentFilter` from `@statewalker/vcs-working-tree`, `installTextconvRunner`, `installMergeDrivers`). A long-running `filter.<d>.process` filter goes through `hookRunner`; without a textconv runner no textconv applies, where git would fail to run the command.

`@statewalker/vcs-utils-node` provides the Node versions (`createNodeGitHostEnvironment`, `createNodeHookRunner`, `createNodeSigner`, `createNodeVerifier`); without a callback the command behaves as git does when the program cannot run. [The architecture page](https://vcs.statewalker.com/docs/architecture/#the-host-supplies-what-a-browser-does-not-have) lists them all.

The API copies JGit's command pattern, so names and option sets map to Git and JGit concepts you already know; the output, exit statuses and on-disk results follow native git (2.5x by default, 2.43 through `setCompatibility` where the two differ).

## How to use it: build a `WorkingCopy`, wrap it in `Git`

```bash
pnpm add @statewalker/vcs-commands
```

No peer dependencies.

| Entry point | Contents |
|-------------|----------|
| `@statewalker/vcs-commands` | Everything below, plus `Git`, `GitCommand`, `TransportCommand`, `ResetMode`, `ListBranchMode`, and re-exported types (`WorkingCopy`, `History`, `Checkout`, `Staging`, `Worktree`, `Blobs`, `Trees`, `Commits`, `Refs`, `Tags`) |
| `@statewalker/vcs-commands/commands` | Command classes (`AddCommand`, `CommitCommand`, `MergeCommand`, ..., `InitCommand`) and their enums (`CheckoutStatus`, `RebaseOperation`, `TagOption`, `RevFilter`, ...) |
| `@statewalker/vcs-commands/errors` | Error classes, all extending `GitApiError` |
| `@statewalker/vcs-commands/results` | Result types, status enums and helpers (`MergeStatus`, `PushStatus`, `isMergeSuccessful`, `isPushSuccessful`, ...) |

An in-memory repository:

```typescript
import { Git } from "@statewalker/vcs-commands";
import { createMemoryHistory } from "@statewalker/vcs-core";
import {
  createMemoryCheckout,
  createMemoryGitStaging,
  createMemoryWorkingCopy,
  createMemoryWorktree,
} from "@statewalker/vcs-working-tree";

const history = createMemoryHistory();
await history.initialize();
await history.refs.setSymbolic("HEAD", "refs/heads/main");

const staging = createMemoryGitStaging();
const checkout = createMemoryCheckout({ staging });
const worktree = createMemoryWorktree({ blobs: history.blobs, trees: history.trees });
const workingCopy = createMemoryWorkingCopy({ history, checkout, worktree });

const git = Git.fromWorkingCopy(workingCopy);

await worktree.writeContent("README.md", new TextEncoder().encode("# Hello\n"));
await git.add().addFilepattern(".").call();
const commit = await git.commit().setMessage("Initial commit").call();
console.log(commit.id);

console.log("Clean:", (await git.status().call()).isClean());

git.close(); // or `using git = ...`: Git implements Disposable
```

For a Git-compatible on-disk repository, open it with `@statewalker/vcs-store-files` over a `FilesApi`. On Node, `openRepositoryFromEnvironment` finds it as git's setup does (discovery from a directory, or `$GIT_DIR` and the other variables) and gives its worktrees:

```typescript
import { Git } from "@statewalker/vcs-commands";
import { openRepositoryFromEnvironment } from "@statewalker/vcs-store-files";
import {
  createNodeFilesApi,
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";

const files = createNodeFilesApi({ rootDir: "/" });
const environment = createNodeGitHostEnvironment({ hookRunner: createNodeHookRunner() });
const { worktrees } = await openRepositoryFromEnvironment({ files, cwd: process.cwd(), environment });
const git = Git.fromWorkingCopy(await worktrees.openCurrent());
console.log((await git.status().call()).isClean());
```

`Git.init().setFilesApi(files).setWorktree(true).call()` creates a new on-disk repository the same way `git init` lays it out, or reopens the one already there; without `setFilesApi` it creates an in-memory one. Over a FilesApi its working copy's `config` is the repository's `<gitDir>/config` (a `GitWorkingCopyConfig`), so a clone's remote and upstream, `remote add` and `git config` land in that file and native git reads them.

`Git` methods (each returns a new command object):

| Area | Methods |
|------|---------|
| Staging and worktree | `add()`, `rm()`, `mv()`, `status()`, `clean()`, `restore()`, `sparseCheckout()` |
| Commits | `commit()`, `log()`, `show()`, `reflog()`, `blame()`, `shortlog()`, `notes(ref?)` |
| Branches | `branchCreate()`, `branchDelete()`, `branchList()`, `branchRename()`, `branchCopy()`, `branchSetUpstream()`, `branchUnsetUpstream()`, `branchShowCurrent()`, `branchEditDescription()`, `checkout()`, `switch()`, `showBranch()` |
| Tags | `tag()`, `tagDelete()`, `tagList()`, `verifyTag()`, `mktag()` |
| Merging and rewriting | `reset()`, `merge()`, `mergeBase()`, `mergeTree()`, `rebase()`, `cherryPick()`, `revert()`, `replay()`, `conflictResolve()`, `rerere()`, `fmtMergeMsg()`, `replace()`, `historyReword()`, `historySplit()`, `historyDrop()`, `historyFixup()`, `historySquash()`, `hunkDependencies()`, `absorb()` |
| Patches | `diff()`, `apply()`, `am()`, `formatPatch()`, `rangeDiff()`, `cherry()`, `patchId()`, `requestPull()` |
| Bisect | `bisect()`, `bisectStart()`, `bisectState(term)`, `bisectSkip()`, `bisectNext()`, `bisectReset()`, `bisectTerms()`, `bisectLog()`, `bisectReplay()`, `bisectRun()` |
| Stash | `stashCreate()`, `stashApply()`, `stashPop()`, `stashDrop()`, `stashList()`, `stashShow()`, `stashBranch()`, `stashStore()`, `stashExport()`, `stashImport()` |
| Operations log | `oplogSnapshot()`, `oplogRestore()`, `oplogList()` (no git counterpart) |
| Worktrees | `worktreeAdd()`, `worktreeList()`, `worktreePrune()`, `worktreeLock()`, `worktreeUnlock()`, `worktreeRemove()`, `worktreeMove()`, `worktreeRepair()` |
| Submodules | `submoduleAdd()`, `submoduleUpdate()`, `submoduleStatus()`, `submoduleInit()`, `submoduleDeinit()`, `submoduleAbsorbGitDirs()`, `submoduleSync()`, `submoduleSetUrl()`, `submoduleSetBranch()`, `submoduleForeach()`, `submoduleSummary()` |
| Inspection | `revParse()`, `revList()`, `describe()`, `nameRev()`, `grep()`, `lastModified()`, `forEachRef()`, `showRef()`, `lsTree()`, `lsFiles()`, `catFile()`, `checkIgnore()`, `checkAttr()`, `checkMailmap()`, `checkRefFormat()`, `formatRev()`, `repoInfo()`, `repoStructure()`, `verifyCommit()`, `var()`, `column()`, `stripspace()`, `urlParse()`, `interpretTrailers()` |
| Plumbing | `readTree()`, `writeTree()`, `checkoutIndex()`, `updateIndex()`, `mergeIndex()`, `mergeOneFile()`, `diffTree()`, `diffIndex()`, `diffFiles()`, `diffPairs()`, `unpackObjects()`, `fastExport()`, `fastImport()`, `archive()` |
| Remotes | `fetch()`, `fetchMultiple()`, `push()`, `pull()`, `clone()`, `lsRemote()`, `backfill()`, `archiveRemote()`, `remoteObjectInfo()`, `remoteAdd()`, `remoteRemove()`, `remoteRename()`, `remoteList()`, `remoteGetUrl()`, `remoteSetUrl()`, `remoteSetHead()`, `remoteSetBranches()`, `remoteShow()`, `remotePrune()`, `remoteUpdate()` |
| Bundles | `bundleCreate()` (`callStream()` streams it, `callToFile(files, path)` writes it), `bundleVerify()`, `bundleListHeads()`, `bundleUnbundle()` (take a stream or `bundleFile(files, path)`); `readBundleStream()`, `writeBundleStream()` |
| Repository maintenance | `gc()`, `repack()`, `prune()`, `packRefs()`, `countObjects()`, `showIndex()`, `fsck()`, `verifyPack()`, `maintenanceRun()`, `maintenanceRegister()`, `maintenanceUnregister()`, `maintenanceStart()`, `maintenanceStop()`, `refsMigrate()` (files to reftable and back), `refsVerify()`, `refsExists()`, `refsList()`, `refsOptimize()` |
| Configuration and hooks | `config()`, `hookRun(name?)`, `hookList(name?)`, `lfsEndpoint()`, `lfsConfig()` |
| Static | `Git.fromWorkingCopy(wc, { transports? })`, `Git.fromWorktreeAdmin(admin)` (bare repositories, for the `worktree*()` commands and index-only plumbing), `Git.init()` |
| Components | `workingCopy`, `history`, `checkoutState`, `worktree` |

A few things git has are deliberately left out: the delayed checkout of long-running filters (`can-delay`), `maintenance run --detach` and `git for-each-repo` (the host schedules and backgrounds runs), `fast-import --stats`, git's terminal credential prompt, and pushing to a dumb HTTP server (git's WebDAV `http-push`).

## Examples

### Staging and committing

```typescript
await git.add().addFilepattern("src/").addFilepattern("package.json").call();

// Stage modifications and deletions of tracked files only (git add -u)
await git.add().addFilepattern(".").setUpdate(true).call();

const commit = await git
  .commit()
  .setMessage("Add feature")
  .setAuthor("Developer", "dev@example.com")
  .call(); // CommitResult: the Commit fields plus `id`

await git.commit().setMessage("Add feature (fixed)").setAmend(true).call();
```

A message is taken as git's `-m` takes it: `commit()` ends its last line and cleans it up (`whitespace` by default, or `commit.cleanup`, or `setCleanupMode(CleanupMode.STRIP | VERBATIM | ...)`), so `"Add feature"` is stored as `"Add feature\n"` and the commit gets native git's id. `merge().setMessage()` cleans up the same way; `tag().setMessage()` uses `strip` by default, as `git tag -m` does (comment lines go). A message that cleans up to nothing is refused (`Aborting commit due to empty commit message.`) unless `setAllowEmptyMessage(true)`. Several `-m` are `addMessage()` calls on `commit()`, `merge()` and `tag()`: each adds a paragraph after a blank line (`git commit -m Subject -m Body` is `commit().addMessage("Subject").addMessage("Body")`). `merge().setCommit(false)` writes `MERGE_MSG` as git does: the message given plus a newline (before any conflicts hint). A stopped merge, cherry-pick, revert or rebase pick appends git's `# Conflicts:` list to `MERGE_MSG`; under the `scissors` cleanup (`commit.cleanup`, or `setCleanupMode(CleanupMode.SCISSORS)` on `merge()`, `cherryPick()` and `revert()`, git's `--cleanup`) the cut line comes first, so the list is cut off with it when the message is committed.

### Branches and checkout

```typescript
import { ListBranchMode } from "@statewalker/vcs-commands";

await git.branchCreate().setName("feature/login").setStartPoint("main").call();
await git.checkout().setName("feature/login").call();

// Create and switch in one step (git checkout -b; refused when the branch exists)
await git.checkout().setName("feature/new").setCreateBranch(true).call();
// git checkout -B: create, or reset an existing branch to the start point
await git.checkout().setName("feature/new").setForceCreateBranch(true).setStartPoint("main").call();

const branches = await git.branchList().setListMode(ListBranchMode.ALL).call();
for (const ref of branches) console.log(ref.name); // "refs/heads/main", ...

await git.branchDelete().setBranchNames("feature/old").call();
await git.branchDelete().setBranchNames("feature/abandoned").setForce(true).call();

// git branch -c: the copy gets the branch's reflog and its branch.<name>.* configuration
await git.branchCopy().setOldName("feature/login").setNewName("feature/login-2").call();

// git switch: branches only; -c/-C, --detach, --orphan, - (the branch before)
await git.switch().setName("main").call();
await git.switch().setName("-").call();
await git.switch().setCreateBranch("topic").setStartPoint("origin/topic").call(); // tracks it
await git.switch().setName("dev").call(); // only origin/dev exists: creates dev tracking it
await git.switch().setDetach(true).setName("v1.0.0").call();
await git.checkout().setDetach(true).call(); // git checkout --detach
// git switch -m: local changes carried over (git 2.55+'s autostash; conflicts labelled
// "feature" / "local", the changes kept as stash@{0} when they conflict)
await git.switch().setName("feature").setMerge(true).call();
```

`checkout()` returns a `CheckoutResult` with `status` (`CheckoutStatus.OK`, `CONFLICTS`, ...), `updated`, `removed` and `conflicts`. Use `addPath()` to restore single files and `setForced(true)` to discard local changes. A new branch tracks a remote-tracking start point as `branch.autoSetupMerge` says (`setTrack(TrackMode.DIRECT | INHERIT | NONE)` for `--track`, `--track=inherit`, `--no-track`). `switch()` refuses what is not a branch with git's message (`fatal: a branch is expected, got tag 'v1.0.0'` and its hint), and refuses while a merge, rebase, cherry-pick or revert is in progress. `setMerge(true)` (`-m`, on `checkout()` too) carries local changes over as git 2.55+ does: when the switch would lose them they are stashed, the switch made, and the stash applied with the labels `<target>` and `local`; a clean apply gives `OK` with the message `Applied autostash.`, a conflicting one gives `CONFLICTS` with `ref` set (the switch was made), the conflicts in the index and worktree and the changes kept as `stash@{0}`.

### Revisions

Every command that takes a revision (`checkout`, `switch`, `reset`, `merge`, `rebase`, `branchCreate`, `diff`, `cherryPick`, `revert`, ...) reads it as git's `get_oid` does, and `revParse()` resolves one as `git rev-parse --verify`:

```typescript
await git.revParse().setRevision("@{u}").call();             // the upstream (branch.<b>.remote/.merge)
await git.revParse().setRevision("feature@{push}").call();   // where push would go (push.default, pushRemote)
await git.revParse().setRevision("HEAD@{2}").call();         // HEAD two moves ago
await git.revParse().setRevision("main@{yesterday}").call(); // main a day ago (git's approxidate)
await git.revParse().setRevision(":/fix typo").call();       // youngest commit whose message matches
await git.revParse().setRevision("v1.0^{tree}").call();      // peeling: ^{commit|tree|blob|tag|object|}
await git.revParse().setRevision("HEAD~2:src/a.ts").call();  // a path in a tree; ":2:a.ts" an index stage
await git.revParse().setRevision("1a2b3c").call();           // an abbreviated id (4 digits or more)
await git.revParse().setRevision("v1.0-3-g1a2b3c4").call();  // `git describe` output: the commit 1a2b3c4
await git.revParse().setPrefix("src").setRevision("HEAD:./a.ts").call(); // relative to a subdirectory
```

Ref names follow git's dwim rules; `@` is HEAD, `@{-N}` the branch left N switches ago, `<ref>@{<n>}` the reflog's nth entry, `<ref>@{<date>}` the ref at that time, `<rev>^{/<regex>}` and `:/<regex>` search commit messages with POSIX extended regexes (`!-` negates). Where git dies, `RevisionError` carries its line (`fatal: no upstream configured for branch 'x'`, `fatal: HEAD does not point to a branch`, `fatal: log for 'main' only has 2 entries`); `revParse()` also returns git's warnings (`warning: log for 'main' only goes back to ...`).

An abbreviated id is looked up as git's `get_short_oid` does it, through the object store's prefix lookup (one loose fan-out directory and a binary search in each pack's idx for the files backend; a prefix scan or key range for the KV and SQL stores). Of several objects sharing the prefix, the one the context needs wins: a committish for `~`, `^`, `^{commit}`, `A..B` and commands that take a commit, a treeish for `<rev>:<path>` and `^{tree}`, else what `core.disambiguate` names (`commit`, `committish`, `tree`, `treeish`, `blob`, `none`). An ambiguity is reported in git's words, its candidates listed as git lists them (tags, commits, trees, blobs), and a ref that is also a short id warns `refname 'x' is ambiguous.` A `describe` name, `<ref>-<n>-g<abbrev>`, reads its abbreviation as a commit (as git 2.5x does, not 2.43, only after a valid ref name and a count). Printed ids are abbreviated as git prints them (`core.abbrev`, auto from the object count, lengthened until unique).

```text
error: short object ID 1a2b is ambiguous
hint: The candidates are:
hint:   1a2b04c tag 2005-04-07 - v1.0
hint:   1a2b8f1 commit 2005-04-07 - Fix the parser
hint:   1a2b3e9 tree
hint:   1a2b77d blob
fatal: Needed a single revision
```

Ranges and revision sets are read as `git log` and `git rev-list` read them: `revList()` lists the commits of `a..b`, `a...b` (the symmetric difference, without the merge bases), `^a`, `x^@` (the parents), `x^!` (x without its parents), `x^-<n>` (x without its nth parent) and `--not`; `revParse().addArgument(...)` prints them as `git rev-parse` does (`^<id>` lines for what is excluded):

```typescript
for await (const c of await git.revList().addRevision("main...feature").call()) console.log(c.id);
const { entries } = await git.revList().addRevision("v1.0..HEAD").addRevision("^hotfix").resolve();
const { lines } = await git.revParse().addArgument("main..feature").call(); // [<feature>, "^<main>"]
```

`revList()` walks with `log()`, so its commits come in `git log`'s order (newest commit date first, `limit_list` when revisions are excluded; `setOrder()` for `--topo-order` and the others). Arguments are revisions only, as before git's `--` (a name that resolves to nothing is `fatal: bad revision 'x'`).

### Log and reset

```typescript
import { ResetMode } from "@statewalker/vcs-commands";

for await (const entry of await git.log().setMaxCount(10).call()) {
  console.log(entry.id.slice(0, 7), entry.message.split("\n")[0]);
}
// More filters: addPath(), setSkip(), setSince(), setUntil(),
// setAuthorFilter(), setCommitterFilter(), setFirstParent(), addRange()

await git.reset().setRef("HEAD~1").setMode(ResetMode.MIXED).call();
await git.reset().setRef("main").setMode(ResetMode.HARD).call();
```

### Merge, rebase, cherry-pick, revert

```typescript
import { RebaseOperation } from "@statewalker/vcs-commands";
import { FastForwardMode, MergeStatus } from "@statewalker/vcs-commands/results";

const result = await git.merge().include("feature/login").call();
if (result.status === MergeStatus.CONFLICTING) {
  console.log("Conflicts in:", result.conflicts);
}

await git
  .merge()
  .include("feature/login")
  .setFastForwardMode(FastForwardMode.NO_FF)
  .setMessage("Merge feature/login")
  .call();

// setUpstream() takes a commit id; setUpstreamBranch() resolves a name and is async
const rebase = await (await git.rebase().setUpstreamBranch("main")).call();
await git.rebase().setOperation(RebaseOperation.CONTINUE).call();
await git.rebase().setOperation(RebaseOperation.ABORT).call();

await git.cherryPick().include(commitId).call();
await git.revert().include(commitId).setNoCommit(true).call();
```

### Replays that keep conflicts (GitButler's format)

```typescript
// a conflicting pick no longer stops the replay: it is written as a conflicted commit
const replay = git.replay().setConflicts("keep").setOnto("main").addRevision("main..topic");
await replay.call(); // exitCode 0; topic moved in one ref transaction
replay.getConflictedCommits(); // [{ original, replayed, entries }]

// later, without a checkout: list the paths, pick a side (or a blob) per path
const { paths } = await git.conflictResolve().setCommit("topic~1").callList();
const result = await git
  .conflictResolve()
  .setCommit("topic~1")
  .resolve("a.txt", "theirs") // "ours" | "theirs" | "base" | { blob, mode? }
  .call();
// result.resolved: true once no path is left; the descendants are replayed onto
// result.commit and the branches move in one transaction

await git.push().setRefSpecs("topic").call(); // refused: ConflictedCommitPushError
await git.push().setRefSpecs("topic").setAllowConflicted(true).call(); // explicit
```

git has no such mode: `git replay` exits 1 on a conflict and moves no ref, which stays the
default (`setConflicts("stop")`). With `setConflicts("keep")` a conflicting commit is written in
[GitButler's conflicted-commit format](https://github.com/gitbutlerapp/gitbutler/blob/989c470dbb96756c7cf392d296b4eeae49614c89/crates/but-core/src/commit/conflict.rs)
(`crates/but-core/src/commit/conflict.rs` and `mod.rs` at commit 989c470), so GitButler and
this library read each other's commits:

- a `gitbutler-conflicted <n>` commit header (`n` conflicted paths), `[conflict] ` before the
  subject and a multi-line `GitButler-Conflict:` trailer after the other trailers; the author,
  the rest of the message and other headers are the original's;
- a tree holding the auto-resolved files at the top level (merge-ort's result with conflicting
  hunks taken from our side, `-X ours`), plus `.conflict-side-0` (our tree: the new base),
  `.conflict-side-1` (their tree: the commit replayed), `.conflict-base-0` (the base: its
  parent's tree), `.auto-resolution` (the auto-resolved tree) and `.conflict-files` (TOML:
  `ancestorEntries`, `ourEntries`, `theirEntries`, the paths of index stages 1, 2 and 3).

The three trees hold what `git merge-tree --write-tree` stages for the same merge, and native
git reads every object (`git fsck --strict`). Descendants are replayed onto the auto-resolution
(and may be conflicted in turn); a conflicted commit replayed again merges its own sides, and
loses its marks when that merge is clean. `conflictResolve()` takes each path from a side,
the base or a blob, as `git checkout --ours|--theirs`, `git show :1:<path>` or an edited file
and `git add` would in a checkout (a side's entry is its index stage, from the merge made again,
so a rename's or a directory/file conflict's stage from another path is taken as git takes it;
a side with no stage at the path removes it, as `git rm`); resolving
only some paths writes a commit still conflicted on the rest. Neither touches the index or the
worktree. `push()` refuses to send a conflicted commit unless `setAllowConflicted(true)`.

### Absorb: fold fixes into the commits they belong to

The changes you have not committed often fix lines that one commit of your branch wrote. `hunkDependencies()` maps each uncommitted hunk to the commits of `base..tip` whose lines it touches, and `absorb()` folds every hunk that depends on exactly one commit into that commit:

```typescript
const map = await git.hunkDependencies().setBase("main").call();
for (const hunk of map.hunks) {
  console.log(hunk.path, hunk.oldStart, hunk.oldLines, hunk.commits); // [] when free
}

const result = await git.absorb().setBase("main").call();
for (const { hunk, commit } of result.absorbed) console.log("folded", hunk.path, "into", commit);
for (const { hunk, reason, commits } of result.left) console.log("left", hunk.path, reason, commits);

// a branch that is not checked out absorbs a tree's changes
await git.absorb().setBase("main").setTip("topic").setTree(treeId).call();
```

Git has no such command; the algorithm is GitButler's `but-hunk-dependency` (first-parent diffs without context merged base to tip into per-path line ranges owned by commits). For the lines a hunk removes, its commits are the ones `git blame base..tip` names; lines it inserts between two lines follow GitButler's rules, adjacent ranges included where GitButler counts them, and a rename carries the ranges along. The result of `absorb()` is what `git commit --fixup=<commit>` per commit followed by `git rebase -i --autosquash <base>` gives, computed in memory with merge-ort picks: messages and authors stay, the branches on the range (and a detached HEAD) move in one ref transaction. Hunks with no dependency, several, a binary file's, a dependency followed by a merge, or a fold that conflicts stay uncommitted and are reported (`setFallbackCommit()` takes the free and ambiguous ones it can). The worktree is never written: with the worktree as the source (default) the absorbed paths' index entries that still hold the tip's version are reset to the new HEAD (staged changes stay staged); with `setSource("index")` the index stays as it is too.

### Bisect

```typescript
// git bisect start main v1.0, then answer for each candidate checked out
let step = await git.bisectStart().setBad("main").addGood("v1.0").call();
while (step.exitCode === 0 && step.candidate && !step.firstBad) {
  step = await git.bisectState((await testsPass()) ? "good" : "bad").call();
}
console.log(step.stdout); // "<id> is the first 'bad' commit" and git show --stat --summary
await git.bisectReset().call();

// git bisect run ./test.sh: the host runs the command (0 good, 125 skip, 1-127 bad)
await git.bisectStart().setBad("main").addGood("v1.0").call();
await git.bisectRun().setCommand(["./test.sh"]).setRunHandler(async ({ commit }) => runTests(commit)).call();
```

The bisect commands run git 2.5x's `builtin/bisect.c` and `bisect.c`: the weights and the halfway choice of `find_bisection` (`--first-parent` too), skipped commits and git's pseudo-random choice away from them, the merge-base checks ("a merge base must be tested", "The merge base ... is bad"), path-limited bisection (history simplification as git's walk does it), the state files (`BISECT_START`, `BISECT_LOG`, `BISECT_TERMS`, `BISECT_NAMES`, `BISECT_ANCESTORS_OK`, `BISECT_FIRST_PARENT`, `BISECT_RUN`, `BISECT_EXPECTED_REV`, `BISECT_HEAD` for `--no-checkout`) and the refs `refs/bisect/*` byte for byte, so native git and these commands continue each other's bisection. Each command returns `stdout` and `stderr` as git prints them and git's `exitCode`; `bisect()` takes git's arguments as given (`["start", "--term-new=broken", "main", "v1"]`). `bisectReplay().setLog(text)` replays a log's text. The checkouts git runs print what `git checkout` prints (`M\t<path>` for local changes kept, "Previous HEAD position was ...", the warning about commits left behind, "Switched to branch ...", how the branch compares with its upstream), the first bad commit is shown as `git show --stat --summary` shows it (the configured format, dates, mailmap and notes), shallow commits have no parents, and `stdout` keeps the bytes of subjects git prints without re-encoding them (`stdoutBytes`). As git does, a `skip <range>` leaves its walk's marks on the commits for the bisection that follows. Not done: `visualize`, and how a branch compares with other refs than its upstream (`status.compareBranches`).

### Diff and blame output as git prints it

```typescript
import { formatBlame, formatBlamePorcelain } from "@statewalker/vcs-commands/results";

// git diff (the index against the worktree), git diff --cached --stat, git diff A B -w -U1
const patch = await git.diff().callText();
const stat = await git.diff().setCached(true).callText("stat");
const ws = await git.diff().setOldTree(a).setNewTree(b)
  .setOptions({ ignoreWhitespace: true, context: 1 }).callText();

// git blame --porcelain, and the default output
const blame = await git.blame().setFilePath("src/main.ts").call();
const porcelain = formatBlamePorcelain(blame);
const text = formatBlame(blame);
```

`callText()` prints the patch, `--stat`, `--numstat`, `--shortstat`, `--name-only` or `--name-status` byte for byte as `git diff` does: `diff --git` headers with mode, rename and `index` lines, quoted paths, "Binary files ... differ", hunks from git's xdiff with function lines (default and `diff=<driver>` builtin patterns), renames (`diff.renames`), and the configuration `git diff` reads (`diff.algorithm`, `diff.indentHeuristic`, `diff.context`, `core.quotePath`, ...). Without trees it compares the index with the worktree (`git diff`); with only an old tree, that tree with the worktree. `formatNoIndexDiff` prints `git diff --no-index` for two files. `call()` still returns the changed paths, with renames only on `setRenames(true)`.

A conflicted path is shown as `git diff` shows it: the combined diff of "ours" and "theirs" against the worktree file (`diff --cc`) in the patch, an unmerged entry and stage 2 against the worktree in the other formats, and the plain worktree file against a tree (`git diff A`). A submodule with tracked changes inside reads `Subproject commit <id>-dirty`. Ids are abbreviated as git abbreviates them (`core.abbrev`, the number of packed objects, and lengthened while another object shares the prefix). A revision that names nothing throws, as git refuses it.

`blame()` runs git's blame algorithm: commits newest first, lines passed to the parents through the same xdiff diff, whole-file renames followed (`setFollowRenames(false)` is `--no-follow`), root commits as boundaries unless `setShowRoot(true)`, `-w`, `-L` ranges, moved and copied lines (`setDetectMoves`, `setDetectCopies`: `-M`, `-C`), `--reverse`, `--first-parent`, ignored revisions (`setIgnoreRevs`, `setIgnoreRevsFiles`), `--contents` and textconv (on by default, `setTextconv(false)`). For git's id width in the default output, pass `formatBlame(blame, { autoAbbrev: await blame.autoAbbrev?.() })`.

The diff side reads the rest of git's diff configuration too: `diff.noprefix`, `diff.mnemonicPrefix`, `diff.orderFile` (`-O`), `diff.ignoreSubmodules`, textconv (through a runner registered with `installTextconvRunner`; without one no textconv applies) and external diff commands (`GIT_EXTERNAL_DIFF`, `diff.external`, run through the host's `hookRunner`), colors, word diff, `-M`/`-C`/`-B`, pickaxe (`-S`, `-G`) and the plumbing formats of `diffTree()`, `diffIndex()`, `diffFiles()` and `diffPairs()`.

### Big and binary files in diff, merge and blame

```typescript
import { DiffFormatter } from "@statewalker/vcs-commands";
import { ContentMergeStrategy } from "@statewalker/vcs-commands/results";

const formatter = new DiffFormatter(workingCopy.history.blobs, { bigFileThreshold: 10 * 2 ** 20 });
const diff = await formatter.format(entry);
console.log(formatter.toString(diff)); // "Binary files a/video.mp4 and b/video.mp4 differ"

await git.merge().include("feature").setContentMergeStrategy(ContentMergeStrategy.UNION).setBigFileThreshold(10 * 2 ** 20).call();
await git.blame().setFilePath("data.csv").setBigFileThreshold(10 * 2 ** 20).call();
```

Diff, merge and blame read sizes from object headers first and never load a file above `bigFileThreshold` (50 MiB by default, git's `core.bigFileThreshold`). They check whether a file is binary as git does, from a NUL byte in its first 8000 bytes, and read only that prefix (`probeBlob` from `@statewalker/vcs-core`). Text under the threshold is still loaded whole, because the diff algorithms need it, by the same single read that checked it (`probeBlob(..., { loadText: true })`).

- `DiffFormatter` shows a big or binary file as `Binary files a/<path> and b/<path> differ` and loads neither side. `oldContent` and `newContent` are set for text files only.
- `merge()` never content-merges a big or binary file. With `ContentMergeStrategy.OURS` or `THEIRS` it takes that side's file whole, as `git merge -X ours` does; with `UNION`, or without a content strategy, the path is a conflict.
- `blame()` rejects for a file above the threshold. A parent version above it is not compared, so the lines stay with the child commit, and it is never a rename candidate.

### Archives

```typescript
import { createLfsFilterDriver } from "@statewalker/vcs-transport-lfs";

const archive = git
  .archive()
  .setTree("HEAD")
  .setFormat("tgz")
  .setFilterDrivers({ lfs: createLfsFilterDriver(lfsStore) }); // a bare repository's drivers
for await (const chunk of archive.callStream()) await writer.write(chunk);
```

`archive()` is `git archive`: tar, zip and git's tar filters (`tgz`, `tar.gz`, `tar.<format>.command`), with the `export-ignore`/`export-subst` attributes and the content conversion a checkout applies. `call()` returns the archive, `callStream()` yields the same bytes in chunks of about 64 KiB, and a blob above `core.bigFileThreshold` is read as a stream, never held. A file a filter driver smudges is streamed too when the driver has `smudgeStream` (as `createLfsFilterDriver` has), so a large Git LFS object goes into the archive chunk by chunk: always in tar formats, in zip only above `core.bigFileThreshold` (a streamed entry with a data descriptor, where git holds the file and writes none; below it the entry is git's). A repository with a worktree uses the drivers of its content filter; `setFilterDrivers` gives them to a bare one. A stream failing midway dies as git's failed smudge, `fatal: <path>: smudge filter <name> failed`. `archiveRemote()` is `git archive --remote`.

### Remotes

```typescript
import { isPushSuccessful } from "@statewalker/vcs-commands/results";

await git.remoteAdd().setName("origin").setUri("https://github.com/user/repo.git").call();

const fetched = await git
  .fetch()
  .setRemote("origin")
  .setCredentials({ username: "user", password: "token" })
  .call();
console.log(fetched.trackingRefUpdates.length, "refs updated");

const pushed = await git.push().setRemote("origin").add("refs/heads/main").call();
if (!isPushSuccessful(pushed)) console.log(pushed.messages);

await git.pull().setRemote("origin").setRemoteBranchName("main").call();
```

`setRemote()` takes a configured remote name or a URL. `pull()` is git's: one fetch, then a merge or rebase of what FETCH_HEAD names for merging; diverged histories need `setRebase(...)` or `pull.rebase`/`pull.ff`, as git refuses to guess. Clone writes into the `WorkingCopy` that the `Git` instance wraps, so start from an empty one:

```typescript
import { Git } from "@statewalker/vcs-commands";

const cloned = await Git.fromWorkingCopy(emptyWorkingCopy)
  .clone()
  .setURI("https://github.com/user/repo.git")
  .setCredentials({ token: "github_pat_xxx" })
  .setProgress(({ phase, done, total }) => console.log(phase, done, total))
  .call();
console.log(cloned.defaultBranch, cloned.headCommit);
```

All transport commands share `setTransports(registry)`, `setCredentials({ username?, password?, token? })`, `setCredentialsProvider(username, password)`, `setCredentialHelper(helper)` (git's `credential.helper` protocol: asked on a 401, told `approve`/`reject`; without one, the configuration's `credential.helper` programs run through the host's `hookRunner`), `setHeaders()`, `setTimeout(ms)`, `setGzipRequests(bool)`, `setWarningCallback(cb)` and `setProgressMessageCallback(cb)` (the server's `remote:` progress lines). `setProgress(monitor)`, which every command has, reports git's own phases (`Receiving objects`, `Resolving deltas`, `Updating files`, ...) with their counts; `setProgressMonitor(cb)` is deprecated: it is accepted and ignored.

Commands that may reach several remotes named by configuration (`pull()`, `fetchMultiple()`, `remoteShow()`, `remotePrune()`, `remoteUpdate()`, `maintenanceRun()`'s prefetch) extend `GuardedTransportCommand`: static credentials and headers go only to the origins they were given for (those added with `addCredentialOrigin`, else the default remote's), never to another host a remote list names. The submodule commands apply the same rule to the URLs a `.gitmodules` names (`setCredentialsForUrl`/`setHeadersForUrl` answer per URL).

### Stash

```typescript
const stashId = await git.stashCreate().setMessage("WIP").call(); // ObjectId | undefined

for (const entry of await git.stashList().call()) {
  console.log(`stash@{${entry.index}}: ${entry.message}`);
}

await git.stashApply().setStashRef("stash@{0}").call(); // StashApplyResult
await git.stashDrop().setStashRef(0).call(); // a 0-based index, not a ref string
await git.stashDrop().setAll(true).call();
await git.stashPop().call(); // apply, then drop when it applied cleanly
```

`stashPop()`, `stashShow()`, `stashBranch()` and `stashStore()` follow `git stash pop|show|branch|store` (git's stdout through `getOutput()`), and `stashExport()`/`stashImport()` write and read git 2.51's exported stash chain byte for byte. `refs/stash` lives in the common git directory, so linked worktrees share one stash, as in git.

### Operations log

The operations log is undo for whole operations, history rewrites above all; it has no git counterpart. A snapshot records the repository's state as an ordinary commit on `refs/oplog`; a restore brings any snapshot back.

```typescript
// before a rewrite
const { commit } = await git.oplogSnapshot().setOperation("rebase").setArguments(["main"]).call();
await git.rebase().setUpstream("main").call();

// undo it: refs, index, worktree and any operation in progress as they were
const { snapshot } = await git.oplogRestore().setSnapshot(commit).call();
// the restore snapshotted the state it replaced: restoring that undoes the restore
await git.oplogRestore().setSnapshot(snapshot).call();

for (const e of await git.oplogList().call()) {
  console.log(e.commit, new Date(e.time * 1000), e.operation, e.arguments.join(" "));
}
```

A snapshot records every ref (or the prefixes given to `setRefs()`), HEAD and the root refs (`ORIG_HEAD`, `CHERRY_PICK_HEAD`, `REBASE_HEAD`, `AUTO_MERGE`, ...), the index with its conflict stages and flags, the worktree as `git stash -u` stores it (`setIncludeUntracked(false)` leaves untracked files out, `setIncludeIgnored(true)` adds ignored ones) and the files of an operation in progress (`rebase-merge/`, `rebase-apply/`, `sequencer/`, `MERGE_*`, `BISECT_*`). Its tree:

```text
index/stage0/<path>   index/stage1..3/<path>   index/flags
worktree/<path>
refs/<i>/name   refs/<i>/target ("<id>" or "ref: <name>")   refs/<i>/tag/<k>   refs/<i>/peeled
state/<path in git's directory>   keep/<id>
```

The first parent is the previous snapshot, the others are the commits the refs and state files name, and the message is the operation's name with `Oplog-Operation:`, `Oplog-Arguments:` (a JSON array) and kin as trailers, so native git keeps every snapshot's objects through `gc` and checks them with `fsck`.

`oplogRestore()` first takes a `restore` snapshot, then moves the refs under `refs/` in one transaction (refs created since the snapshot are deleted unless `setKeepNewRefs(true)`; HEAD, symbolic refs and root refs follow on their own, and tag objects deleted since are written back), brings the worktree and the index to the snapshot (untracked files go only when the snapshot recorded them; ignored files stay) and replaces the operation's state files, so a snapshot of a stopped rebase restores the stop and native `git rebase --continue` takes it up.

`refs/stash` is never recorded nor moved (its entries live in its reflog). `refs/oplog` is shared by every worktree and each snapshot names the worktree it was taken in (`Oplog-Worktree:`, a bare repository's own `main` included): restoring another worktree's snapshot, or moving (or pointing HEAD at) a branch checked out in another worktree, refuses the restore before anything changes (`OplogRestoreRefusedError`) unless `setForce(true)`.

A restore that would overwrite what its own snapshot cannot give back (an ignored file, a nested repository or a submodule standing where a recorded file goes) is refused whatever the options, and its snapshot is taken back. Reflogs are not rewound: a restore logs `oplog: restore <id>` instead.

### Tags

```typescript
await git
  .tag()
  .setName("v1.0.0")
  .setMessage("Release 1.0.0")
  .setTagger("Developer", "dev@example.com")
  .call();
await git.tag().setName("v0.9.0").setObjectId(commitId).call();

const tags = await git.tagList().call(); // Ref[]
await git.tagDelete().setTags("v0.9.0").call();
```

### Checking a repository: fsck and verify-pack

```typescript
const result = await git.fsck().setRepositoryFiles({ files }).setUnreachable(true).call();
console.log(result.output); // "dangling commit 1234…", "missing blob 5678…"
console.error(result.errorOutput); // "error in tree 9abc…: duplicateEntries: …"
console.log(result.exitCode); // git's bits: 1 objects, 2 reachability, 4 packs, 8 refs

const packs = await git.verifyPack().setRepositoryFiles({ files })
  .addPack(".git/objects/pack/pack-1234….idx").setVerbose(true).call();
```

`fsck()` prints what `git fsck` prints, in git's order: the object checks use git's message ids and severities (`fsck.<msg-id>` config, `setStrict`), and `missing`, `dangling` and `unreachable` objects come out in the order of git's object hash table. With `setRepositoryFiles` it also reads loose objects from their files and verifies packs (checksums, CRC-32s, hashes); without it, it checks the objects of `history.objects` (memory, KV and SQL stores). By default it reproduces `git fsck --no-references` of git 2.45 and later: the ref database checks plain `git fsck` runs first are `git refs verify`, which is `refsVerify()` here; `setCompatibility("2.43")` reproduces git 2.43, HEAD checks included. Over a files repository it also verifies the commit-graph and the multi-pack-index as git's fsck does.

The rest of git's housekeeping is here too, over a files repository: `gc()` is `git gc` (reflog expiry, pack-refs, cruft packs, prune, `worktree prune`, `rerere gc`, the commit-graph, and git's `gc.pid` lock), `repack()` covers `-a`/`-A`/`-d`/`-k`, `--cruft`, `--geometric`, `--write-midx` (incremental layers too), bitmaps and delta islands, `prune()`, `countObjects()` and `showIndex()` are the plumbing of the same names, and `maintenanceRun()` runs git's maintenance tasks in the foreground (`maintenanceStart()`/`maintenanceStop()` hand the schedule to the host's `maintenanceScheduler`). `refsMigrate()` switches a repository between the files and reftable ref storages.

### Errors

```typescript
import { RefNotFoundError } from "@statewalker/vcs-commands/errors";

try {
  await git.checkout().setName("nonexistent").call();
} catch (error) {
  if (error instanceof RefNotFoundError) console.log(error.message); // "Ref not found: nonexistent"
}
```

| Area | Errors |
|------|--------|
| Command | `MissingArgumentError`, `InvalidArgumentError`, `IncompatibleOptionsError`, `NotImplementedError`, `StoreNotAvailableError` |
| Refs | `RefNotFoundError`, `RefAlreadyExistsError`, `InvalidRefNameError`, `CannotDeleteCurrentBranchError`, `DetachedHeadError`, `NoHeadError`, `NotMergedError` |
| Add / checkout | `NoFilepatternError`, `PathNotInIndexError`, `PathNotFoundInTreeError`, `NotADirectoryError` |
| Commit | `NoMessageError`, `EmptyCommitError`, `UnmergedPathsError` |
| Merge | `MergeConflictError`, `InvalidMergeHeadsError`, `NotFastForwardError`, `MultipleParentsNotAllowedError`, `NoMergeBaseError`, `InvalidMainlineParentError` |
| Rebase | `NoRebaseInProgressError`, `UpstreamRequiredError`, `CommitNotFoundError` |
| Remotes / transport | `RemoteAlreadyExistsError`, `RemoteNotFoundError`, `InvalidRemoteError`, `TransportError`, `AuthenticationError`, `PushRejectedException`, `NonFastForwardError` |
| Stash / tag | `InvalidStashIndexError`, `StashNotFoundError`, `StashApplyFailedError`, `InvalidTagNameError` |

## Internals

### How a command runs

```
Git.fromWorkingCopy(wc)
   |
   +-- git.commit()            new CommitCommand(wc)
         .setMessage(...)      setters only record options
         .call()               checks "callable", then:
             wc.checkout.staging  -> writeTree()
             wc.history.commits   -> store()
             wc.history.refs      -> set(branch)
```

Every command extends `GitCommand<T>`. Remote commands extend `TransportCommand<T>`, which adds credentials, headers, timeout and progress callbacks. `Git` holds no state besides the `WorkingCopy` and a closed flag.

### Why commands are single-use

A command records options in fields and `call()` acts on them. Running it twice would reuse half-consumed state (a resolved upstream, a parsed refspec list), so `call()` marks it spent. A second call throws `Command CommitCommand has already been called`. After `git.close()`, every factory method throws `Git instance is closed`. Closing `Git` does not close the underlying stores.

### How revisions are resolved

Every command resolves names through one revision resolver, git's `get_oid`: dwim ref names, abbreviated ids (with `core.disambiguate` and git's ambiguity lines), `@{-N}`, `@{u}`, `@{push}`, reflog selectors, `~`, `^`, peeling, `:/<regex>` and `<rev>:<path>` (see [Revisions](#revisions)). A command that wants a commit peels tags and refuses a tree or blob with git's lines (`error: object <id> is a tree, not a commit`, `fatal: ...`); a name that resolves to nothing throws `RefNotFoundError` or the command's own git line.

### How remote commands reach a remote

`fetch`, `push`, `pull`, `clone`, `lsRemote` and the other remote commands pick a transport by the URL (after `url.<base>.insteadOf` and `protocol.<name>.allow`): paths and `file://` URLs use git's local transport, served in process; a regular file holding a bundle is a bundle remote; anything else goes through the `GitTransportRegistry` of `setTransports()` or `Git.fromWorkingCopy(wc, { transports })`. `createDefaultTransports()` from `@statewalker/vcs-transport` registers smart and dumb HTTP over the global `fetch`; give it `openSocket` for `git://`, `exec` for SSH and `extExec` for `ext::`, each a host callback returning a `MessagePort` or duplex (on Node, `connectSocketPort` from `@statewalker/vcs-utils-node/files`). The client speaks protocol v0, v1 and v2 (`protocol.version`), reads `http.*` settings per URL, and handles shallow and partial clones (`setFilter`, with lazy fetches of promised objects through `installPromisorFetcher`), bundle URIs, packfile URIs, push certificates (`setSigned`) and SHA-256 repositories. A clone takes the remote's hash, as git's does: an empty destination of the other format is made again in it (`CloneResult.workingCopy`), and one that cannot reopen itself gets `CloneCommand.setReopener(format => ...)`, which submodule clones pass, so a submodule of the other hash clones too. The reference-transaction hook writes the repository's null id (64 zeros under SHA-256) for a side without an id.

Received packs are imported into `workingCopy.history`. Remotes are stored as `[remote "<name>"]` entries in `WorkingCopy.config` (`.git/config` for a file-backed working copy), so `remoteAdd()` must run on the same `WorkingCopy` before `setRemote("origin")` can resolve. A name that is not configured is taken as a URL, as git takes it, so a typo shows up as a transport error.

### Large repositories on small hosts

A bundle is read and written piece by piece, never held whole, and a memory profile bounds what the pack code keeps:

```ts
import { bundleFile, Git } from "@statewalker/vcs-commands";
import { SMALL_HOST_MEMORY_PROFILE } from "@statewalker/vcs-core";

// create: written beside the path, moved over it once complete
await git.bundleCreate().addArgument("--all").callToFile(files, "export/project.bundle");

// clone from it, by a name of your choice
const { git: copy } = await Git.init()
  .setFilesApi(files)
  .setGitDir("copy.git")
  .setBare(true)
  .setMemoryProfile(SMALL_HOST_MEMORY_PROFILE)
  .call();
await copy
  .fetch()
  .addBundle("project", bundleFile(files, "export/project.bundle"))
  .setRemote("project")
  .setRefSpecs("refs/heads/*:refs/heads/*")
  .call();
```

`addBundle` and the bundle commands also take bytes, or any `{ read() }` that gives the bundle's chunks anew at each call. A bundle inside the repository's FilesApi can be named by its path instead.

`SMALL_HOST_MEMORY_PROFILE` is for hosts with 128 MB, such as a Durable Object. Set a profile once: `setMemoryProfile` when the repository is created, `createGitFilesBackend({ files, gitDir, memory })` when it is opened, or `memory` in the host environment for every repository the host opens; `repack`, `gc`, `fsck`, `fetch`, `push` and the bundle commands follow it. It does not bound a single object that has to be held whole: a large file stored as a delta needs its base and its result in memory, up to the profile's `maxObjectSize`.

### Serving a repository

`servedRepositoryOf(opened, options?)` turns a repository opened with `Worktree.openRepository` into the `ServedRepository` that `@statewalker/vcs-transport`'s servers take (`serveGitConnection`, `createGitDaemon`, `createServedFetchHandler` for smart and dumb HTTP): its config's `receive.*`, `uploadpack.*` and hidden refs, the branches its worktrees have checked out, its receive hooks (`options.hooks`), and `git upload-archive`. A served upload-pack never fetches promised objects lazily unless `options.lazyFetch` allows it.

A push of a served non-bare repository's checked-out branch follows `receive.denyCurrentBranch`; under `updateInstead` `servedRepositoryOf` runs the push-to-checkout hook, else brings the worktree that has the branch checked out to the pushed commit. A server holding a working copy without linked worktrees (`Git.init()` over a browser FilesApi, a window serving its repository to a peer) does it with `pushToDeployWorkingCopy(workingCopy, newOid)`, git's `push_to_deploy`, handed to the transport as `updateWorktree`:

```typescript
import { pushToDeployWorkingCopy } from "@statewalker/vcs-commands";

const served = {
  repository,
  refStore,
  settings: {
    bare: false,
    denyCurrentBranch: "updateInstead" as const,
    // "Working directory has unstaged changes" / "staged changes" refuses the ref;
    // undefined: the worktree and index now match newOid, and receive-pack moves the ref
    updateWorktree: (_ref: string, newOid: string) => pushToDeployWorkingCopy(workingCopy, newOid),
  },
};
```

### What breaks, and how it looks

- `push().call()` does not throw on rejection. Check `isPushSuccessful(result)` or each `remoteUpdates[i].status`. `push().callOrThrow()` throws `NonFastForwardError` or `PushRejectedException` instead.
- Merge conflicts are not thrown: `merge()` returns `status: MergeStatus.CONFLICTING` with `conflicts`. Only some merges throw, for example `Cannot fast-forward merge; branches have diverged` with `FastForwardMode.FF_ONLY`, or `No merge base found`.
- A `WorkingCopy` without history or staging fails at first use with `WorkingCopy.history is required for commands` or `WorkingCopy.checkout.staging is required for commands`.
- A command that needs a worktree, run on a bare repository's working copy (`Git.fromWorktreeAdmin`), fails as git does: `fatal: this operation must be run in a work tree`.
- Commands that need a commit in an empty repository fail with `HEAD cannot be resolved` (`NoHeadError`).
- `commit()` without a message fails with `Commit message is required`; with unresolved conflicts, `Cannot commit with unresolved conflicts`.
- Where git dies, many commands throw a `GitApiError` whose message is git's own stderr lines; plumbing commands (`catFile()`, `lsFiles()`, `lsTree()`, `showRef()`, ...) and the helpers returning `PlumbingTextOutput` give git's exit status and stderr instead of throwing.

### Constraints

- `status()` reads as `git status` does: HEAD against the index, the worktree against the index (`modified`, `missing`, `untracked`), renames (`renamed`, as `status.renames=true`; `setRenames(false)` is `--no-renames`; `status.renames=copies` gives copies), the content of populated submodules (`setIgnoreSubmodules()`), and the untracked files in git's `normal` mode unless `setUntrackedFiles("all")`. `formatStatusPorcelain(status, 1 | 2)` prints `--porcelain[=v2]`, `callText()` the long format.
- `stashCreate()` on a working copy with an index and a worktree uses a built-in provider; `setWorkingTreeProvider(provider)` replaces it.
- `merge()` with several heads (`include("a").include("b")`) is an octopus, as git's octopus strategy; with several merge bases it builds git's virtual merge base. Merge drivers named by the `merge` attribute are host callbacks registered with `installMergeDrivers(workingCopy, { name: createMergeDriver(fn) })`; each gets git's configured `merge.<driver>.driver` as `command`. A configured `merge.<driver>.driver` with no registered driver runs through the host's `hookRunner`, as git's `ll_ext_merge` runs it (temporary `.merge_file_XXXXXX` files, `%O %A %B %L %P %S %X %Y`, `%A` read back); without a hook runner the path is a conflict keeping ours, with a warning. Filter and textconv drivers work the same way (`installContentFilter`, `installTextconvRunner`), and a `filter.<driver>.process` long-running filter is spoken to through the hook runner's `start`.
- `FetchResult.remoteStderr` and `PushResult.remoteStderr` hold the server's side-band messages as git writes them to stderr (`remote: <line>` plus eight spaces, each line's own CR or LF, control characters masked as git 2.55+ masks them under `sideband.allowControlCharacters`, raw under 2.43 compatibility). A fetch or push that throws (a band-3 error) carries the same text, read with `remoteStderrOf(error)` (vcs-transport). `PushResult.messages` keeps the raw payloads, and `fetchOutputText`/`pushOutputText` leave the remote lines out.
- `Git.init()` (an `InitCommand`) creates an in-memory repository, or with `setFilesApi()` one on disk laid out as `git init` lays it out (`setBare`, `setInitialBranch`, `setObjectFormat("sha256")`, `setRefFormat("reftable")`, `setShared`, `setTemplate`, `setSeparateGitDir`). Its `InitResult` has `git`, `workingCopy`, `repository`, `initialBranch`, `bare`, `gitDir`, and git's `hints`, `warnings`, `reinitialized` and `shared`. Over a FilesApi the working copy's configuration is `<gitDir>/config` itself, so what commands configure (a clone's `[remote "origin"]`, `remote add`, `git.config()`) is in the file after a reopen. Without `setObjectFormat`, the format is `$GIT_DEFAULT_HASH`, else `init.defaultObjectFormat`, else SHA-1; with a host environment asking for git 3.0 (`setEnvironment(env)` where `env.breakingChanges` is true, `createNodeGitHostEnvironment({ breakingChanges: true })` on Node) it is SHA-256, as git master's `git init` chooses, and the default branch (`main`) and ref format (`reftable`) follow git 3.0 too:

  ```typescript
  const { git } = await Git.init()
    .setFilesApi(files)
    .setWorktree(true)
    .setEnvironment(createNodeGitHostEnvironment({ breakingChanges: true }))
    .call(); // a SHA-256 repository on `main` with reftable refs
  ```
- `stashDrop().setStashRef(n)` takes an index; without reflog support only index 0 is valid.
- Bundlers: a few rarely used parts (the fsck of fetched objects, `receive.autogc`'s maintenance, the promisor fetcher's credential helper and transports) are loaded with `await import()`. Since 0.20 these imports survive a Vite 5 or 6 build of a page; earlier versions failed there with `TypeError: Cannot destructure property ...` (an `after-push task failed` on every push, a lazy fetch or fetch fsck that never ran).

### Dependencies and why

- `@statewalker/vcs-core`: object stores, refs, packs, commit/tree serialization.
- `@statewalker/vcs-working-tree`: `WorkingCopy`, `Checkout`, `Staging`, `Worktree` interfaces, the `GitHostEnvironment` and memory implementations.
- `@statewalker/vcs-transport`: the fetch, push and serve protocols and their connectors.
- `@statewalker/vcs-store-files`: the git-compatible files backend (configuration, refs, index, packs, gc) the commands drive over a `FilesApi`.
- `@statewalker/vcs-store-mem`: in-memory staging for `InitCommand` and the temporary indexes some commands build.
- `@statewalker/vcs-utils`: hashing, compression, regexes, dates and byte helpers.
- `@statewalker/webrun-rpc`: `duplexOverPort`, the stream over a `MessagePort` that the fsmonitor daemon client speaks.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the class hierarchy and extension points.

## License

MIT
