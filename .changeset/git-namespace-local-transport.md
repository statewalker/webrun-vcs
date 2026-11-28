---
"@statewalker/vcs-working-tree": minor
"@statewalker/vcs-utils-node": minor
"@statewalker/vcs-transport": minor
"@statewalker/vcs-commands": minor
---

`GIT_NAMESPACE` on the client side: `GitHostEnvironment.namespace` (the Node host environment reads `$GIT_NAMESPACE`) makes a local remote's in-process upload-pack and receive-pack serve that ref namespace, as git's spawned ones inherit the variable (a bad value is their `bad git namespace path` death), and receive hooks of a namespaced push, local or served (git://, smart HTTP), run with `GIT_NAMESPACE` set as git's do. New fields: `ReceivePackHookContext.namespace`, `ServedRequestContext.namespace`, `ReceivePackConfig.namespaceName`, `RemoteSessionOptions.namespace`.
