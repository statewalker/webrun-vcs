---
"@statewalker/vcs-core": patch
"@statewalker/vcs-store-files": patch
---

Ref stores follow native git where the twins of JGit's `RefDirectoryTest` and `BatchRefUpdateTest` found them apart:

- A batch refused while git would be preparing its transaction (an old value that does not match, a directory/file conflict, a held lock) tells the reference-transaction hook `preparing` with the updates as asked, as git 2.5x's `update-ref --stdin` does before it dies; the files store then also tells `aborted` for the nested packed-refs transaction of the deletions queued before the refused update. `refusedInPrepare(rejected)` (vcs-core) says which refusals these are.
- `createReflog` (git's `REF_FORCE_CREATE_REFLOG`) also creates HEAD's log when HEAD names the updated branch, as `split_head_update` keeps the flag; `reflogInChain` is deprecated (always true).
- The files store reads a loose ref as git's `parse_loose_ref_contents`: an object id at the start of the file followed by the end or whitespace (`zoo<id>` and `<id>012345 junk` are broken refs, no longer read as refs), names `check_refname_format` refuses (`refs/heads/x.lock`) name no ref, and at most five refs are read along a chain of symbolic refs (git's `SYMREF_MAXDEPTH`).
