---
title: "A repository in memory: add, commit, log"
description: The porcelain API end to end, in your browser tab.
---

The porcelain API end to end. `Git.init()` creates a repository over an in-memory FilesApi:
a worktree in `/demo` and git's own `.git` layout beside it. Commands are built with chainable
setters and run once with `call()`, as in JGit.

```js cell hidden
import { step } from "@site/lib/git-demo.ts";
import { render, text } from "@site/lib/render.ts";
```

## The first commit

```js cell echo run
const first = await step(null, "Initial commit", async (repo) => {
  await repo.write("README.md", "# Hello\n");
  await repo.write("src/index.ts", 'export const greeting = "hello";\n');
  await repo.git.add().addFilepattern(".").call();
  return repo.commit("Initial commit");
});
display(render(first));
```

After Run, the log's first line starts with the commit's id, abbreviated. It is native git's id
for the same two files, author and date: commit the same files with
`GIT_AUTHOR_NAME=Ada GIT_AUTHOR_EMAIL=ada@example.com` (and the same `GIT_COMMITTER_*`), both
dates set to `1767225600 +0000` and `commit.gpgSign` off, and git prints the same id.

## A change: status and diff

The step returns `git diff`, as git prints it; the cell shows it above the repository.

```js cell echo run
const changed = await step(first, "README.md changed, not staged", async (repo) => {
  await repo.write("README.md", "# Hello\n\nA repository that lives in this tab.\n");
  return repo.git.diff().callText();
});
display(text(changed.output));
display(render(changed));
```

## The second commit and the log

```js cell echo run
const second = await step(changed, "Describe the project", async (repo) => {
  await repo.git.add().addFilepattern("README.md").call();
  await repo.commit("Describe the project");
  return repo.git.log().callText({ oneline: true });
});
display(text(second.output));
display(render(second));
```

The worktree is clean again: `git status` says so in its own words. The repository's own
tutorial covers the same ground with more commands:
[apps/examples/02-porcelain-commands](../../../apps/examples/02-porcelain-commands).
