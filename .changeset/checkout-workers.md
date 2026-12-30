---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-store-files": minor
"@statewalker/vcs-commands": minor
---

A checkout, reset, merge or clone can write several files at once: `GitHostEnvironment.checkoutWorkers`
(default 1, as before) says how many, for hosts whose storage answers slowly but takes several requests.
Links and files over 1 MiB are still written alone, so what is held stays bounded.
