---
"@statewalker/vcs-commands": minor
---

fast-import: `setCatBlobOutput(WritableStream)` is `--cat-blob-fd`, a second stream taking exactly the `cat-blob`/`ls`/`get-mark` answers (one awaited chunk per answer) while the rest stays on the output; `setMaxPackSize`, `setDepth`, `setBigFileThreshold`, `setActiveBranches` and `setExportPackEdges` accept git's pack options from the command line, checked as git checks them and otherwise ignored (objects stay loose; the edges file is created empty) (statewalker/webrun-vcs#563)
