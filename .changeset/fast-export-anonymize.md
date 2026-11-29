---
"@statewalker/vcs-commands": minor
---

`git fast-export --anonymize` (`FastExportCommand.setAnonymize`) and `--anonymize-map=<from>[:<to>]` (`addAnonymizeMap`): paths (per component), ref names (their `refs/heads/`, `refs/tags/`, `refs/remotes/` or `refs/` kept), idents, commit and tag messages, blob contents and raw object ids are replaced by git's counted tokens in git's order, so the stream is native git's byte for byte; an empty map token is git's option error (exit 129) and a map without `--anonymize` dies as git does.
