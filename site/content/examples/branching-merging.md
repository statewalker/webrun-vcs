---
title: Branch, diverge, merge
description: A three-way merge, then a conflict and its resolution.
---

`git checkout -b`, a commit on each side, then `git merge`. When the branches change different
files, the three-way merge makes a merge commit with two parents. When they change the same
line, it stops with a conflict that you resolve and commit.

```js cell hidden
import { step } from "@site/lib/git-demo.ts";
import { render, text } from "@site/lib/render.ts";
```

## A shared start

```js cell echo run
const start = await step(null, "Start the notes", async (repo) => {
  await repo.write("notes.md", "# Notes\n\n- first idea\n");
  await repo.write("greet.txt", "hello\n");
  return repo.commitAll("Start the notes");
});
```

```js cell
render(start)
```

## Two branches, different files

```js cell echo run
const diverged = await step(start, "feature and main diverge", async (repo) => {
  await repo.git.checkout().setName("feature").setCreateBranch(true).call();
  await repo.write("feature.md", "A feature, built on its own branch.\n");
  await repo.commitAll("Add the feature");

  // Back on main: checkout rewrites the worktree, so feature.md is gone here.
  await repo.git.checkout().setName("main").call();
  await repo.write("notes.md", "# Notes\n\n- first idea\n- second idea\n");
  await repo.commitAll("Add a second idea");
});
```

```js cell
render(diverged)
```

## A three-way merge

```js cell echo run
const merged = await step(diverged, "git merge feature", (repo) =>
  repo.git.merge().include("feature").setMessage("Merge branch 'feature'").call(),
);
```

The merge's status is **${String(merged.output.status)}**. The merge commit has two parents, and
its tree holds both changes:

```js cell
render(merged)
```

## The same line on both sides: a conflict

```js cell echo run
const conflicting = await step(start, "both branches change greet.txt", async (repo) => {
  await repo.git.checkout().setName("feature").setCreateBranch(true).call();
  await repo.write("greet.txt", "hello from feature\n");
  await repo.commitAll("Feature greeting");
  await repo.git.checkout().setName("main").call();
  await repo.write("greet.txt", "hello from main\n");
  await repo.commitAll("Main greeting");
  return repo.git.merge().include("feature").call();
});
```

The merge stops: **${String(conflicting.output.status)}**. `greet.txt` holds both sides between
conflict markers, and `git status` lists it under "Unmerged paths":

```js cell
render(conflicting)
```

## Resolve and commit

```js cell echo run
const resolved = await step(conflicting, "resolved", async (repo) => {
  await repo.write("greet.txt", "hello from both\n");
  await repo.git.add().addFilepattern("greet.txt").call();
  await repo.commit("Merge branch 'feature'");
  return repo.git.log().callText({ graph: true, oneline: true });
});
```

```js cell
text(resolved.output)
```

```js cell
render(resolved)
```

The repository's own tutorial goes further (fast-forward, rebase):
[apps/examples/04-branching-merging](../../../apps/examples/04-branching-merging).
