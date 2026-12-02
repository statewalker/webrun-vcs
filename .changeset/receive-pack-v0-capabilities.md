---
"@statewalker/vcs-transport": patch
---

receive-pack's v0 capability line matches git's `show_ref` byte for byte (statewalker/webrun-vcs#764): `report-status report-status-v2 delete-refs side-band-64k quiet atomic ofs-delta`, then `push-cert=<nonce>`, `push-options`, `session-id=<sid>`, and `object-format=<hash> agent=<agent>` always, for SHA-1 repositories too, over git://, smart HTTP and the local transport. `receivePackV0Capabilities` builds the line. `withPushCertCapability` stays exported but no server path uses it.
