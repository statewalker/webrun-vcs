---
"@statewalker/vcs-core": patch
"@statewalker/vcs-commands": patch
"@statewalker/vcs-store-files": patch
---

Commits and tags whose ident lines git's `split_ident_line` reads only in part (no email, no date or zone, an extra `>`, a date that is no number) are read instead of refused: `parsePersonIdent` follows ident.c, marking such idents `malformed: "ident" | "date"` (writers still refuse them), so `rev-list`, `log` (its formats and `pretty.c`'s placeholders), `show` and `fast-export` (with `--anonymize`'s `Malformed Ident`) walk and print them as native git does. Reflog lines are still read strictly (`parseStrictPersonIdent`), as git's reflog readers take such a line for corrupt.
