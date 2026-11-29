---
"@statewalker/vcs-utils": minor
"@statewalker/vcs-core": minor
"@statewalker/vcs-transport": minor
"@statewalker/vcs-commands": minor
---

receive-pack's per-object limit is now the caller's to set (JGit's `ReceivePack.setMaxObjectSizeLimit`; git has no such setting, so no config key gives it): `ReceivePackConfig.maxObjectSize` (also `ServeOverDuplexOptions`/HTTP `receivePack.maxObjectSize`, a served repository's `ReceivePackHost.maxObjectSize`, and `PushCommand.setLocalReceiveMaxObjectSize` for a local path's in-process receive-pack) is passed to the pack import as `PackImportOptions.maxObjectSize` (store and transport facade alike, default 1 GiB). A pushed pack holding a larger object is refused as git reports its child's death: `unpack index-pack abnormal exit` or `unpack-objects abnormal exit` by `receive.unpackLimit`, every ref `unpacker error`, nothing kept. New: `ObjectTooLargeError` (vcs-core, a `PackError` with `size` and `limit`) and `DeltaResultTooLargeError` (vcs-utils) (statewalker/webrun-vcs#382).
