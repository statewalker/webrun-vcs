/**
 * `repack --write-midx` with `repack.midxMustContainCruft=false` outside a geometric repack, against
 * the git on PATH (`repack-midx-cruft-native-support.ts`).
 */
import { midxCruftTwins } from "./repack-midx-cruft-native-support.js";

midxCruftTwins("repack --write-midx and cruft packs, non-geometric (t7704)");
