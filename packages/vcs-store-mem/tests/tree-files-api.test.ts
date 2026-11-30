/**
 * `createTreeFilesApi` over the memory stores (statewalker/webrun-vcs#276).
 */

import { createMemoryHistory } from "@statewalker/vcs-core";
import { createTreeFilesApiTests } from "@statewalker/vcs-testing";
import { createMemoryObjectStores, MemoryRefs } from "../src/index.js";

createTreeFilesApiTests("Memory history", async () => ({ history: createMemoryHistory() }));

createTreeFilesApiTests("Memory object stores", async () => ({
  history: { ...createMemoryObjectStores(), refs: new MemoryRefs() },
}));
