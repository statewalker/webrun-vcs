---
title: A real .git directory
description: Git's own layout over a FilesApi, offered as a zip native git can read.
---

Every file goes through a FilesApi: the Node filesystem (`createNodeFilesApi`), OPFS in a
browser (`webrun-files-browser`), or, here, memory in this tab. `Git.init()` writes git's own
layout through it: loose objects, refs, reflogs, the binary index. The repository below is
committed and tagged, every file of it is listed, and the folder is offered as a zip: unzip it
and run `git log --stat`, `git status` and `git fsck`.

```js cell hidden
import { readBytes, step } from "@site/lib/git-demo.ts";
import { zipFiles } from "@site/lib/zip.ts";
import { render } from "@site/lib/render.ts";
```

```js cell echo run
const tagged = await step(null, "two commits and a tag", async (repo) => {
  await repo.write("README.md", "# Made in a browser tab\n");
  await repo.write("src/app.ts", 'console.log("hello from a tab");\n');
  await repo.commitAll("Initial commit");
  await repo.write("README.md", "# Made in a browser tab\n\nOpen it with git: git log, git status, git fsck.\n");
  await repo.commitAll("Say how to open it");
  await repo.git.tag().setName("v1.0").call();
});
display(render(tagged));
```

## What was written

```js cell echo run
const written = [];
for await (const entry of tagged.workspace.files.list("/demo", { recursive: true })) {
  if (entry.kind !== "file") continue;
  const bytes = await readBytes(tagged.workspace.files, entry.path);
  written.push({ path: entry.path.slice("/demo/".length), bytes });
}
const inGitDir = written.filter((file) => file.path.startsWith(".git/")).length;
display(html`<p>${written.length} files, ${inGitDir} of them in <code>.git</code>.</p>`);
display(Inputs.table(
  written.map(({ path, bytes }) => ({ size: bytes.length, path })),
  { header: { size: "bytes" }, rows: 30, select: false },
));
```

## Take it to native git

```js cell echo run
const archive = zipFiles(written);
const href = URL.createObjectURL(new Blob([archive], { type: "application/zip" }));
display(html`<a download="repository.zip" href=${href}>Download repository.zip (${(archive.length / 1024).toFixed(1)} KB)</a>`);
```

Unzip it and run git in the folder: `git log --stat`, `git status` (clean), `git fsck` (no
errors), `git tag` (`v1.0`).

The store behind this layout is [packages/vcs-store-files](../../../packages/vcs-store-files).
