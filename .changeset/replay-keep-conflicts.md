---
"@statewalker/vcs-commands": minor
"@statewalker/vcs-transport": minor
---

`ReplayCommand.setConflicts("keep")`: a conflicting pick is written as a GitButler conflicted commit (the `gitbutler-conflicted` header, the `[conflict] ` prefix and `GitButler-Conflict` trailer, the auto-resolved tree with `.conflict-side-0`, `.conflict-side-1`, `.conflict-base-0`, `.auto-resolution` and `.conflict-files`) and the replay goes on; `git.conflictResolve()` lists and resolves such a commit's paths without a checkout and replays its descendants; `push()` refuses to send a conflicted commit unless `setAllowConflicted(true)`. send-pack's `prePush` callback now also receives the remote's advertised refs (statewalker/webrun-vcs#853).
