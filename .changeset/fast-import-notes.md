---
"@statewalker/vcs-commands": minor
---

`git fast-import` imports notes: `N <dataref> <commit-ish>`, `N inline` and a null id removing a note, laid out with fast-import's fanout (re-fanned as the count crosses a factor of 256), so notes trees and commits are native git's (t9300 series Q, t9301).
