---
title: "Branches, refs and merging"
description: "Refs and symbolic refs, HEAD, atomic ref updates and reflogs, checkout, and fast-forward and three-way merges in StateWalker VCS."
---

[Concepts](/docs/concepts/) · run it: [Branching & merging example](/examples/branching-merging/)

[Objects](/docs/concepts/object-model/) never change, so a branch cannot be an object. It is a
**ref**: a name that points at a commit id and moves when you commit. The [branching & merging
example](/examples/branching-merging/) creates a branch, lets two lines of history diverge and
merges them in your tab.

## A ref is a name for an id; HEAD is a ref to a ref

Branches live under `refs/heads/`, tags under `refs/tags/`, what was fetched from a remote under
`refs/remotes/<remote>/`. A **symbolic ref** points at another ref instead of an id: `HEAD` normally
names the current branch (`refs/heads/main`), so committing moves that branch. A detached HEAD holds
an id directly.

```ts title="refs in vcs-core"
await history.refs.setSymbolic("HEAD", "refs/heads/main"); // HEAD names a branch
const head = await history.refs.resolve("HEAD");                // follows it: { name, objectId }

// several refs at once: every command or none, each checked against the value it expects
const r = await history.refs.batch([
  { name: "refs/heads/main", old: oldMain, new: newMain },
  { name: "refs/tags/v1", old: null, new: tagId },   // must not exist yet
]);
if (!r.ok) console.log(r.rejected); // [{ name, reason: "mismatch" | "invalid-name" | ... }]
```

Names are checked as git checks them: `isValidRefName` gives the verdict of `git check-ref-format`,
and every store refuses a direct value that is not a full lowercase hex id. A batch checks the
`old` values the same way: an id of the wrong width (a 40-hex `old` in a SHA-256 repository) is
refused as `invalid-object-id`, not compared and reported as a `mismatch`. A symbolic ref is
written with `setSymbolic`, never as a value.

## Ref updates are atomic, and logged

`refs.batch` applies every command or none, checked as `git update-ref --stdin` checks it: each
`old` must match, a ref may appear once, and `refs/a` and `refs/a/b` cannot both exist.
`compareAndSwap` is a one-command batch, which is what makes concurrent writers safe: a commit moves
the branch only if nobody moved it since. Batches keep reflogs as git does with
`core.logAllRefUpdates=true`. The memory, SQL, KV and git-files stores all apply batches atomically,
each its own way (one transaction, one compare-and-swap, git's lock files); see [storage
backends](/docs/concepts/storage/#one-history-several-backends).

## Checkout moves HEAD and rewrites the worktree

Refs are history; the files you edit are not. `git.checkout()` and `git.switch()` (in
`vcs-commands`) point HEAD at another branch and update the index and the files of
`vcs-working-tree` to that branch's tree, refusing, with git's messages, where that would lose local
changes. That is why the example's `feature.md` disappears when it switches back to `main`: the file
is in the feature branch's tree, not in main's. The [architecture](/docs/architecture/) page
explains why history, checkout and worktree are separate parts.

## A merge joins two lines of history

`git.merge()` first finds the **merge base**, the best common ancestor of the two commits
(`commits.findMergeBase`, as `git merge-base --all`). Then:

- **Already up to date**: the other commit is an ancestor of ours; nothing to do.
- **Fast-forward**: ours is an ancestor of theirs; the branch simply moves to their commit, and no
  commit is created. `FastForwardMode.NO_FF` refuses this and always makes a merge commit; `FF_ONLY`
  refuses anything else.
- **Three-way merge**: the lines diverged. Each path is compared in three trees, base, ours and
  theirs: a path changed on one side only takes that side's version; a path changed on both sides
  gets a line-level merge, which conflicts where the two changes overlap.

```text title="the example's history"
      A ── B ── D        main      D: "Add a second idea"
            \    \
             C ── M     merge     M: parents D and C, tree = merge(base B, ours D, theirs C)
           feature
```

The three-way merge is a port of git's **merge-ort**, with its rename detection; when there are
several merge bases, they are merged first into a virtual base, as git does. A clean result is a
merge commit with two parents. A conflicting one leaves git's conflict markers in the files, the
three versions staged at index stages 1 to 3, and git's state files (`MERGE_HEAD`, `MERGE_MSG`,
`ORIG_HEAD`), so native git can continue or abort a merge this code started, and the other way
round. The same machinery runs cherry-pick, revert, rebase and stash apply.

Two features go beyond git. `git.absorb()` folds each uncommitted hunk into the one commit of the
branch whose lines it touches (the commits `git blame` names, after GitButler's hunk dependency
map), as `commit --fixup` plus `rebase -i --autosquash` would, in memory. And
`git.replay().setConflicts("keep")` does not stop at a conflict. It writes
the conflicting commit in GitButler's conflicted-commit format (the auto-resolved files, plus the
base, ours and theirs trees and the list of conflicted paths in its tree), replays the descendants
on top and moves the branches. `git.conflictResolve()` resolves such a commit later, path by path,
without a checkout, and `push()` refuses to send one unless explicitly allowed.

```ts title="merge in vcs-commands"
import { FastForwardMode, MergeStatus } from "@statewalker/vcs-commands/results";

await git.checkout().setName("feature").setCreateBranch(true).call(); // git checkout -b feature
// ... commit on feature, switch back to main, commit there ...
const result = await git.merge().include("feature").call();
if (result.status === MergeStatus.CONFLICTING) console.log(result.conflicts);

await git.merge().include("feature").setFastForwardMode(FastForwardMode.NO_FF).call(); // always a merge commit
```

`result.status` is a `MergeStatus`: `FAST_FORWARD`, `ALREADY_UP_TO_DATE`, `MERGED`, `CONFLICTING`,
`FAILED` (refused before anything was written, git's error in `message`) and the squash and
no-commit variants. Strategies `ours`, `resolve` and octopus are there too; `theirs` is refused, as
git refuses it.

## Where to go next

- [The transport](/docs/concepts/transport/): how refs and objects move between repositories.
- The [vcs-commands reference](/docs/packages/vcs-commands/): branches, checkout, merge, rebase,
  cherry-pick.
- The [vcs-core reference](/docs/packages/vcs-core/): refs, batches and reflogs in detail.
