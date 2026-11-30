---
"@statewalker/vcs-transport": patch
"@statewalker/vcs-commands": patch
---

`SidebandRelay` (vcs-transport) ports git's `demultiplex_sideband` (statewalker/webrun-vcs#709). It writes what a git client prints for the side-band packets it reads:
- **Band 2:** each line as `remote: <line>` with git's eight-space suffix, a line split across packets held until its end, and a held line written with a newline at the flush.
- **Band 3:** the server's error as `remote: <message>`.
- **Refusals:** git's lines for a bad band, an empty packet, or the stream ending inside the side-band.

git 2.5x masks control characters (`^G`, `^?`) and keeps ANSI color sequences unless `sideband.allowControlCharacters` says otherwise, while git 2.43 writes them raw (`compatibility`).

`requestRemoteArchive` now relays through it. An archive stream that ends without its flush, or that holds an empty packet, now ends as git's does: `archive: unexpected disconnect while reading sideband packet` or `archive: protocol error: missing sideband designator`, exit 1. Before, it died with exit 128 or skipped the packet. `RemoteArchiveCommand` passes on the git version and the URL-matched `sideband.allowControlCharacters`.
