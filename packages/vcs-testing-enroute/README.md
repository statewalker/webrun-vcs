# @statewalker/vcs-testing-enroute

Enroute as a second smart-HTTP server oracle, beside Gitea (`vcs-testing-gitea`). Private test
infrastructure: never a dependency of a published package.

```sh
ENROUTE=1 pnpm --filter @statewalker/vcs-testing-enroute test
```

The tests start a pinned [Enroute](https://github.com/enroute-sh/enroute) release, run our
`fetch` (protocol v2 and v0) and `push` (v0) from `@statewalker/vcs-transport` against it, and let
native git judge the result: fresh native clones of what we pushed, and an export of what we
fetched, each checked with `git fsck --strict`. Without `ENROUTE=1` they are skipped.

## What runs

- `tests/git-oracle.test.ts`: `enroute dev` (no hooks, repositories created on push). Clone and
  incremental fetch over v2 and v0; push of a new repository, a fast-forward, an atomic push with
  a push option, a deletion; shallow (`depth`, deepen, unshallow); a `blob:none` partial clone
  and a promisor fetch of one blob by id; the predicted refusals (`deepen-since`, `deepen-not`,
  signed push), each of which must fail with an error, not a hang, and leave both repositories
  intact; an `OPTIONS` preflight, recording Enroute's CORS answer.
- `tests/sha256-oracle.test.ts`: `enroute dev` cannot allow SHA-256, so the node runs as
  `enroute --config file:///… serve` with dev's generated configuration plus
  `[ledger] allow_sha256 = true`; the repository is made with
  `enroute repo create <key> --object-format sha256`, then pushed, cloned natively and fetched
  back over v2 and v0.
- `tests/release.test.ts`: the pin and its checks, run everywhere.

Each oracle test records its outcome as a row of the research note's prediction table
(statewalker/statewalker-root#607, `enroute-and-webrun-vcs.md` §1): set `ENROUTE_RESULTS` to a
file and the rows are appended there. The `Enroute oracle` workflow points it at its job summary.

## The release

`src/release.ts` pins Enroute 0.4.2 and the SHA-256 of each archive as its `SHA256SUMS` lists it.
An archive is used only when three things agree: the pin, the `SHA256SUMS` downloaded beside it,
and its bytes. It is cached in `ENROUTE_CACHE_DIR` (default `~/.cache/webrun-vcs-enroute`, which
must be private to the user), hashed again when copied into each node's private temporary
directory, and unpacked there. `ENROUTE_ARCHIVE` names a local copy of the archive to use instead
of downloading it (it must still match). Linux x86-64 and arm64 and macOS arm64 have releases.

## The stand-in

`ENROUTE=1 ENROUTE_STAND_IN=http-backend` runs the same tests against native `git http-backend`
instead of Enroute. It is no oracle: it exists so the test code can be run and debugged where
executing Enroute is not allowed. The checks of Enroute's own answers (the server-side refusals,
CORS) skip under it.
