---
title: Live examples
description: Git in your browser tab, with the StateWalker VCS packages.
tableOfContents: false
---

Each page runs the packages in your browser: no server, nothing installed. A page is a
sequence of steps: press a step's **Run** button to run its code (the steps before it run
first), and its result (repositories, command output) appears right under the button.

Every step works on a copy of the previous step's repositories, so editing or running one step
again never changes what another step shows. Commits carry a fixed author and fixed dates, so
their ids are the ones native git gives the same content, and they are the same for every
visitor.

| Page | What it shows |
|---|---|
| [A repository in memory](/examples/quick-start/) | `add`, `commit`, `status`, `diff`, `log`: the porcelain API end to end |
| [Git's bytes, checked by the browser](/examples/object-model/) | a blob, a tree and a commit, inflated and hashed by the browser itself |
| [Branch, diverge, merge](/examples/branching-merging/) | a three-way merge, then a conflict and its resolution |
| [A real `.git` directory](/examples/git-directory/) | git's own layout over a FilesApi, offered as a zip native git can read |
| [Clone, push, fetch](/examples/fetch-push/) | two repositories in the tab, then the same over smart HTTP |
| [Playground](/examples/playground/) | a repository you drive yourself |

The examples share one small helper of the site, `lib/git-demo.ts`:

- `step(previous, label, fn)` forks the previous step's workspace, runs `fn` on its `/demo`
  repository and snapshots every repository afterwards;
- `repo.commit(message)` is `git.commit().setMessage(message)` with the next fixed date
  (`commitAll` stages everything first, as `git add -A`);
- `render(step)` shows each repository's `git log --graph`, `git status` and files; a step's
  cell ends with `display(render(step))`, so its Run button shows the result right under it
  (`display(text(output))` shows a command's output as git prints it).

The packages themselves are the npm packages `@statewalker/vcs-commands`,
`@statewalker/vcs-core`, `@statewalker/vcs-store-files`, `@statewalker/vcs-utils` and
`@statewalker/vcs-transport`.
