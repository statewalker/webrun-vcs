---
"@statewalker/vcs-transport": minor
"@statewalker/vcs-commands": minor
---

git 2.56's `--negotiation-include`: `FetchCommand.setNegotiationIncludes` (else `remote.<name>.negotiationInclude`, an empty value clearing the list) sends those commits as `have` lines before the negotiator's own, in protocol v0 (once), v2 (every round) and `--negotiate-only`, in git's oidset order (new export `oidsetOrder`), each reported to the negotiator through the new `FetchNegotiator.haveSent` (git's `have_sent`). `push.negotiate` passes the pushed remote's `negotiationRestrict` values in place of the pushed ids and its `negotiationInclude` values (send-pack's `negotiate` callback may now answer undefined: no negotiation ran). `remote.<name>.negotiationRestrict` now resets on an empty value and is read for a remote named by URL or path too; protocol v2 replays every acknowledged commit in git's oidset order; push updates tracking refs only through the remote's configured fetch refspecs. Under 2.43 compatibility none of this exists, as in git 2.43.
