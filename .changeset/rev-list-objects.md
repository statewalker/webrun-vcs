---
"@statewalker/vcs-core": patch
"@statewalker/vcs-commands": patch
---

`git rev-list --objects` lists objects as native git does (list-objects.c's traverse_commit_list over the revision walk): the walk's commits (with `--parents`, `--boundary` marks...), then the tags, trees and blobs given in git's pending order and each shown commit's tree depth first, as `<id> <name>` (a tag's `tag` name, `<rev>:<path>`'s path, a space alone for a root tree, names cut at a newline), pruned by the pathspec as git's non-recursive `diffopt.pathspec` prunes them, without what the uninteresting parents' trees hold. Every walk option applies (`--max-count`, `--first-parent`, `--since`, paths...), `--count` counts the objects, and `--disk-usage --objects` counts this listing. vcs-core's `listObjects` takes the walk's commits (`commits`) and a pathspec (`entryInteresting`); `RevisionArgEntry.path` keeps a name's path; `TreePathspec.recursive` turns off wildcard matching of directories.
