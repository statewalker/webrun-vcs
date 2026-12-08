---
title: Playground
description: A repository you drive yourself.
tableOfContents: false
---

A repository in memory that you drive: edit a file, commit, create a branch, switch, merge.
After every action the panes show git's own `git log --graph` and `git status`. Make two
branches change the same line of `README.md` and merge them to see a conflict: fix the file,
save it and commit. `Reset` starts again.

```js cell hidden
import { playground } from "@site/lib/playground.ts";
```

```js cell
await playground()
```
