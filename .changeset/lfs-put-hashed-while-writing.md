---
"@statewalker/vcs-transport-lfs": minor
---

LFS `put(content, expected?)` takes the oid as optional (statewalker/webrun-vcs#887): without one, `createFilesLfsStore` and `contentStoreLfsObjects` hash the content while writing it and store it under the oid they computed, in one pass; a successful result now carries `oid`. An oid or size given is checked as before: a mismatch, including a stream shorter or longer than the size, fails the put and makes nothing visible (`createFilesLfsStore` removes its temporary file; the content-store view records no mapping and leaves the refused bytes to the content store's `gc`, as before). `FilesApi` is unchanged (the human's decision on #887): a declared size lives only where it is enforced, as `Blobs.store(content, size)`, whose enforcement now has native-git-checked tests.
