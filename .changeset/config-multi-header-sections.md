---
"@statewalker/vcs-store-files": patch
---

`GitWorkingCopyConfig`'s `renameSection`, `copySection` and `unsetSection` now put the changes not saved yet into the file's lines first and then edit them as git's `config.c` does, so a sequence of edits writes what the same `git config` commands write in order: a header written after another on its line (`[a] [b]`) is neither renamed nor removed (git: `no such section`), and values read after a copy match the file written. A key added to a section whose last header shares its line (`[a][b]`) is written right after that header, splitting the line, as git does.
