---
"@statewalker/vcs-commands": minor
---

`git fast-export` passes the walk options git's `setup_revisions` reads among its arguments (`--first-parent`, `--full-history`, `--no-merges`, `--simplify-merges`, `--ancestry-path`; `--reverse` and `--topo-order` change nothing) and takes `--end-of-options` as git does (2.44+ hands it to the revision parser, 2.43's option parser drops it); an option neither knows is fast-export's usage error (exit 129). With no revision named nothing is walked.
