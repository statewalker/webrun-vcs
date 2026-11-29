---
"@statewalker/vcs-commands": minor
---

`git fast-export` takes pathspecs (`-- <path>...`, `FastExportCommand.addPath`): only commits changing them are exported, their parents rewritten past the others and their `M`/`D` lines limited to the paths; refs and tags of commits left out move to the nearest exported ancestor (`--tag-of-filtered-object=rewrite`) or are reset to the null id, and `--import-marks` with paths implies `--full-tree`, as in git. Mixed revision and path arguments (`RevListCommand.addArgument`, `git log <args>`) now read `--all`, `--branches`, `--tags`, `--remotes`, `--glob`, `--exclude` and `--end-of-options` as git's `setup_revisions` does.
