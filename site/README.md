# @statewalker/vcs-site

The StateWalker VCS website, at **https://vcs.statewalker.com**, built by the statewalker site
kit, [`@statewalker/site-astro`](https://www.npmjs.com/package/@statewalker/site-astro)
(`sw-site`: Astro and Starlight with Observable cells). Its live examples run the workspace's VCS
packages in the visitor's tab. `site.json` says what the site holds (the sidebar, and the
repository's Markdown files it renders as pages); `content/` holds the pages written for the
site, `design/` its look, `lib/` the code the cells import.

```sh
pnpm install                                               # at the repository root
pnpm --filter "@statewalker/vcs-site^..." run build        # the packages the cells import (exports → dist/)
npx -p @statewalker/site-astro sw-site dev site            # serve with live reload
npx -p @statewalker/site-astro sw-site check site          # build, then open every page in Chromium
pnpm --filter @statewalker/vcs-site test                   # the helpers' tests (native git and unzip on PATH)
```

The packages' `exports` point at `dist/`, so build them before `dev` or `check`, and again after
changing one. `check` builds the site into `dist/`, opens every page in Chromium and fails on a
cell error, a console error, a broken link or a missing `#anchor`.

## What is where

```
site.json            title, sidebar, and `files`: the repository Markdown rendered as pages
content/index.md     home (a landing page: the hero comes from its front matter)
content/docs/        getting started, architecture, apps and demos, the concept pages
content/examples/    the live examples: quick start, branching and merging, the object model,
                     a real .git directory, clone/push/fetch, the playground
design/              the site's look, a Starlight plugin over the kit's base design (below)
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

Cells import the site's code as `@site/lib/<file>.ts`. A cell's `${…}` in prose must not hold a
string literal: the Markdown typographer turns its quotes into curly ones before it runs; put
such an expression in a cell.

`lib/zip.ts` writes its zip by hand because jszip does not bundle beside the cells of kit 0.2.1;
it can go back to jszip once a kit release with the fix (0.2.2) is on npm.

### The repository's Markdown

The package reference pages are the packages' own README files, at `/docs/packages/<name>/`
(the private test packages' too, in the sidebar's "Test infrastructure" group), and the guides
are `docs/example-applications.md`, `docs/publishing.md` (at `/docs/installing/`) and
`docs/releasing.md`, at `/docs/<slug>/`; a package's own guides sit under its page
(`packages/vcs-transport/docs/transports.md` at `/docs/packages/vcs-transport/transports/`,
`packages/vcs-utils/docs/PORT-STREAM.md` at `/docs/packages/vcs-utils/port-stream/`). `site.json` `files` maps each file to its page; the kit rewrites relative links
between them (a rendered file goes to its page, anything else to GitHub). To publish another
file, add it to `files` and to `nav`. When a page moves, add its old path to `redirects`, with and
without the trailing slash.

`content/docs/architecture.md` and the home page draw the packages as layers, each with its
runtime workspace dependencies: update their `uses` lines when a package's `dependencies`
change.

## Design

`design/index.ts` is a Starlight plugin: the kit's `baseDesign` (Tailwind v4, the shadcn/ui
token contract, the light and dark themes) with this site's tokens (`design/tokens.css`: a Git
orange, hue about 45 to 55, with a red secondary), Inter and JetBrains Mono, dark code blocks,
the VCS mark and a top bar with the main links (`components/SiteTitle.astro`), a grid hero with
a gradient headline (`components/Hero.astro`) and a footer in columns
(`components/Footer.astro`). The words the chrome shows are in `design/config.ts`.
`design/theme.css` holds the component styles and the classes the content's HTML uses (the home
page's cards, the layer figure). The design reads no content. Edit `:root` and `.dark` in
`tokens.css` to re-skin.

## Publishing

`.github/workflows/site.yml` builds and checks the site on every pull request that touches it
(or the packages and Markdown files it renders), and publishes it from `main` to the httpeers
static-site host, as statewalker/cellb.dev does. A site there is a first-level prefix of the
`sites` bucket on `https://s3.httpeers.net` (S3 on RustFS), named after its domain, served for
`Host: <domain>` at once (old files for up to 60 s). The host follows the build's `_redirects`
(from `site.json` `redirects`) and `_headers`. The publishing key must be allowed to write the
`vcs.statewalker.com/` prefix and nothing else: never RustFS's root pair, which can rewrite or
delete every site in the bucket.

### Why vcs.statewalker.com needs DNS records and a Caddy block

The site lives at **vcs.statewalker.com**, and vcs.statewalker.org redirects to it with a 301.
Both names are served by the httpeers server (163.172.46.87), which has no wildcard for them, so
each needs a DNS record and an exact-name block in statewalker/httpeers `deploy/Caddyfile`:

| Name | DNS | Caddyfile |
| --- | --- | --- |
| `vcs.statewalker.com` | Cloudflare: `A vcs 163.172.46.87`, **DNS only** (grey cloud) | `reverse_proxy sites:3000` (the `vcs.statewalker.com` prefix) |
| `vcs.statewalker.org` | Gandi LiveDNS: `vcs A 163.172.46.87` | `redir https://vcs.statewalker.com{uri} permanent` |

The record must be DNS only. Proxied through Cloudflare, the name would resolve to Cloudflare's
addresses: Caddy's HTTP-01 challenge would then pass through Cloudflare's edge, and visitors would
get Cloudflare's certificate in front of the server's. Caddy gets the certificates itself, over
HTTP-01, once the names resolve to the server; before that it logs `challenge failed` and
browsers show a TLS error. Check a deployment with `curl -sI https://vcs.statewalker.com/`
(`200`) and `curl -sI https://vcs.statewalker.org/x` (`301`, `location:
https://vcs.statewalker.com/x`).
