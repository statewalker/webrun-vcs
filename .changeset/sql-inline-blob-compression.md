---
"@statewalker/vcs-store-sql": minor
---

Native SQL blobs stored inline (up to 256 KB) are deflated when that saves at least 10% (`storage_type = 'inline-z'`, schema version 11). Old rows keep reading; `SqlGcStrategy.compact()` converts them, and rolling back below version 11 inflates them again. `initializeSchema` now refuses a database of a newer schema version instead of misreading it.
