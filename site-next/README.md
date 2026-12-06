# site-next: the VCS site on the site kit

The StateWalker VCS site as a folder for [`@statewalker/site-astro`](https://github.com/statewalker/statewalker-knowledge/tree/main/packages/site-astro)
(Astro + Starlight with Observable cells), beside the live Astro site in `site/`. Today it holds
the live examples as cell pages: they run the workspace's VCS packages in the visitor's tab, as
`site/src/examples/` and `site/src/playground/` do. When the site moves to the kit
(statewalker/statewalker-root#573), this folder becomes `site/` and the old one goes.

```
site.json            title, sidebar (the kit's schema; `sitePath` points edit links here)
content/index.md     home
content/examples/    the live examples: quick start, branching and merging, the object model,
                     a real .git directory, clone/push/fetch, the playground
lib/git-demo.ts      Workspace (an in-memory FilesApi of repositories) and step(): each step
                     forks the previous one, so a cell that runs again changes nothing else
lib/render.ts        a step as panes: git log --graph, git status, the worktree's files
lib/http-remote.ts   a repository served over smart HTTP inside the page (requests recorded)
lib/objects.ts       loose objects inflated and hashed by the browser's own zlib and SHA-1
lib/zip.ts           a stored zip of a repository, for native git
lib/playground.ts    the playground widget
tests/               the helpers, against native git (ids, unzip, fsck)
```

Commits get a fixed author and dates one minute apart from 2026-01-01, so a page's ids are the
ones native git gives the same content, the same for every visitor.

## Build and check

The kit is not on npm yet (statewalker/statewalker-root#570). Until it is, run it from a
statewalker-knowledge checkout:

```sh
pnpm install                                               # here, at the repository root
pnpm --filter "@statewalker/vcs-site-next^..." run build   # the packages the cells import
node <statewalker-knowledge>/packages/site-astro/dist/cli.mjs dev site-next
node <statewalker-knowledge>/packages/site-astro/dist/cli.mjs check site-next
```

`check` builds the site, opens every page in Chromium and fails on a cell error, a console
error or a broken link. `pnpm --filter @statewalker/vcs-site-next test` runs the helpers' tests
(native git and `unzip` on PATH).

Cells import the site's code as `@site/lib/<file>.ts`. A cell's `${…}` in prose must not hold
a string literal: the Markdown typographer turns its quotes into curly ones before it runs; put
such an expression in a cell.
