---
"@statewalker/vcs-core": minor
---

`Blobs.read(id, { start, length })` reads a range of a blob (statewalker/webrun-vcs#888): exactly the bytes `git cat-file blob <id> | dd skip=<start> count=<length>` (byte units) gives, for loose objects, packed entries and deltas. A blob held in memory (a resolved delta, a small packed entry) is cut from that buffer and kept for the next range read (32 MiB at most); a streamed blob is inflated only up to the range's end and released. `readBlobRange(blobs, id, range)` falls back to `load` for a `Blobs` without `read`.
