# Releasing Packages

Public packages in this repository are versioned with [Changesets](https://github.com/changesets/changesets)
and published to npm from CI. Nobody needs to version or publish by hand.

## How a release happens

1. A pull request is merged to `main` and CI passes.
2. A CI job compares each public package's packed contents with the version on npm. For every
   package that differs and has no changeset yet, it writes one: a patch bump, or a minor bump on
   a `0.x` package when one of its dependencies moved past a breaking version.
3. The job opens (or updates) a pull request titled `chore: version packages` with the version
   bumps and `CHANGELOG.md` entries. CI runs `@statewalker/vcs-commands`' whole test suite on that
   pull request, where other pull requests run only the test files their change reaches.
4. Merging that pull request publishes the changed packages to npm with provenance. CI
   authenticates to npm through trusted publishing (OIDC), so no npm token is stored in GitHub.
   A trusted publisher can only be added to a package that already exists, so a new package's
   first version is published by hand before the version pull request that releases it merges.

Private packages (`@statewalker/vcs-testing`, `@statewalker/vcs-testing-gitea`,
`@statewalker/vcs-integration-tests`, the website in `site/` and everything in
`apps/`) are never published to npm.

## Choosing the bump or the changelog text yourself

The automatic changeset is a patch with a generic summary. To choose the bump type or write the
changelog entry, add a changeset to your pull request:

```bash
pnpm changeset
```

The prompt asks which packages changed, the bump type for each, and a summary. It writes a
markdown file in `.changeset/`; commit it with your change:

```markdown
---
"@statewalker/vcs-core": minor
"@statewalker/vcs-utils": patch
---

Add streaming support for large blob operations.
```

| Type | When to use |
|------|-------------|
| **patch** | Bug fixes, docs, internal refactoring |
| **minor** | New features; on `0.x` packages, also breaking changes |
| **major** | Breaking changes to the public API of a `1.x`+ package |

One changeset per logical change. The summary becomes the `CHANGELOG.md` entry, so write it for
users of the package.

`pnpm lint:check` (run by CI) refuses a changeset that names a private package or a package
outside the workspace, and a `major` bump of a `0.x` package: on `0.x` a breaking change is a
`minor`, and 1.0.0 is set by hand in `package.json`. CI also compares each package's API with the
version on npm and fails a breaking change that no changeset or version bump declares.

## Dependency updates

Dependency updates arrive as weekly pull requests from Dependabot (`.github/dependabot.yml`),
and newer `@statewalker/*` releases within the declared ranges as lockfile-only pull requests
from the `Update @statewalker` workflow. They go through the same CI and release flow as any other
change.

## Published packages

| Package | Description |
|---------|-------------|
| `@statewalker/vcs-core` | Git object model, refs, packs, history |
| `@statewalker/vcs-utils` | Hashing, compression, diff, streams |
| `@statewalker/vcs-utils-node` | Node.js adapters: files, sockets as MessagePorts, hooks, signing |
| `@statewalker/vcs-working-tree` | Index, checkout, worktree, status |
| `@statewalker/vcs-commands` | High-level Git operations |
| `@statewalker/vcs-transport` | Git protocols (fetch, push, clone) |
| `@statewalker/vcs-transport-adapters` | Core to transport adapters |
| `@statewalker/vcs-transport-lfs` | Git LFS batch protocol, basic transfer |
| `@statewalker/vcs-transport-xet` | Hugging Face Xet reads, webrun-chunks LFS transfer |
| `@statewalker/vcs-transport-httpeers` | git and Git LFS over an httpeers mesh |
| `@statewalker/vcs-store-files` | File-backed storage backend |
| `@statewalker/vcs-store-mem` | In-memory storage backend |
| `@statewalker/vcs-store-kv` | Key-value storage backend |
| `@statewalker/vcs-store-sql` | SQL storage backend |
| `@statewalker/vcs-workspace` | File sync and versioning orchestration |
