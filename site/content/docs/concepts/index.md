---
title: "Concepts"
description: "The ideas behind the live examples: git's object model, refs and merging, storage and the .git layout, and the wire protocol, as StateWalker VCS implements them."
tableOfContents: false
---

Each [live example](/examples/) runs one idea of git in your tab. These pages explain those ideas
as this code implements them, and link back to the example that shows each one. For the package
structure, read [Architecture](/docs/architecture/); for every API and error message, the package
references in the sidebar.

- [The object model](/docs/concepts/object-model/): Blobs, trees, commits and tags; the loose
  object format; why an id is the SHA-1 of the bytes; packs and deltas. Shown by
  [A repository in memory](/examples/quick-start/), [Git's bytes, checked by the browser](/examples/object-model/),
  [A real .git directory](/examples/git-directory/).
- [Branches, refs and merging](/docs/concepts/branches-and-merging/): Refs and symbolic refs,
  HEAD, atomic ref updates and reflogs; checkout; fast-forward and three-way merges. Shown by
  [A repository in memory](/examples/quick-start/), [Branch, diverge, merge](/examples/branching-merging/).
- [Storage and the .git layout](/docs/concepts/storage/): The storage stack from typed stores down
  to raw bytes; the backends; the .git directory vcs-store-files writes. Shown by
  [A real .git directory](/examples/git-directory/).
- [The transport](/docs/concepts/transport/): Git's wire protocol v0, v1 and v2: upload-pack and
  receive-pack as state machines over HTTP, git://, ssh or any MessagePort or duplex. Shown by
  [Clone, push, fetch](/examples/fetch-push/).
