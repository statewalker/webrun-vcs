/**
 * `git repack --write-midx=incremental` (git 2.55+): repack-midx.c's `write_midx_incremental`.
 * Once the new packs are installed, the multi-pack-index chain is rebuilt by a plan of steps,
 * each giving one layer of the new chain (newest first):
 *
 * - WRITE: a new layer over the given packs (`multi-pack-index write --incremental
 *   --no-write-chain-file --base=<next step's layer> --stdin-packs`);
 * - COMPACT: layers `from`..`to` of the old chain merged into one (`multi-pack-index compact
 *   --incremental --no-write-chain-file <from> <to>`);
 * - COPY: a layer of the old chain kept as it is.
 *
 * Without `--geometric` the plan only appends (`repack_make_midx_append_plan`): one WRITE of the
 * new packs, then every old layer copied. With it (`repack_make_midx_compaction_plan`) the WRITE
 * also takes the packs of a rewritten tip layer left above the geometric split, then absorbs old
 * layers while the merging condition holds (the layer so far has at least `1/splitFactor` of the
 * next one's objects); the rest of the chain is walked again, adjacent layers compacted under the
 * same condition, the others copied. The chain file is locked first and written last, then the
 * layers no longer named are removed (`clear_incremental_midx_files`).
 *
 * ```typescript
 * await writeIncrementalMidx({ files, gitDir, names: ["<new pack id>"], splitFactor: 2 });
 * ```
 */
import {
  clearIncrementalMultiPackIndex,
  type FilesApi,
  joinPath,
  loadMultiPackIndex,
  MIDX_CHAIN_DIR,
  MIDX_CHAIN_FILE,
  type MultiPackIndex,
} from "@statewalker/vcs-core";
import { atomicFilesOver } from "@statewalker/vcs-utils/files";
import type { ObjectFormat } from "@statewalker/vcs-utils/hash";
import type { GitHostEnvironment } from "@statewalker/vcs-working-tree";
import { multiPackIndexCompact, multiPackIndexWrite } from "./multi-pack-index.js";

/** A pack of the geometric repack's progression (`pack_geometry`), ascending by object count. */
export interface IncrementalMidxGeometryPack {
  /** the pack's base name (`pack-<id>`, or a custom `<name>-<id>`) */
  name: string;
  /** its object count (`p->num_objects`) */
  count: number;
  /** whether a layer of the existing chain names it (`p->multi_pack_index`) */
  midx: boolean;
}

/** git's `pack_geometry` as the compaction plan reads it. */
export interface IncrementalMidxGeometry {
  packs: readonly IncrementalMidxGeometryPack[];
  /** packs below this index were rolled up */
  split: number;
  /** a rolled-up pack belonged to the tip layer (`midx_tip_rewritten`) */
  tipRewritten: boolean;
}

export interface WriteIncrementalMidxOptions {
  files: FilesApi;
  gitDir?: string;
  /** the ids of the packs the repack wrote (git's sorted `names`) */
  names: readonly string[];
  /** a geometric repack's progression: the compaction plan; absent, the append plan */
  geometry?: IncrementalMidxGeometry;
  /** `repack.midxSplitFactor` (default 2) */
  splitFactor?: number;
  /** `--bitmap` for every step (the repack's write_bitmaps > 0) */
  bitmap?: boolean;
  /**
   * git master (after 2.56): repack-midx.c's `midx_included_packs` as `.idx` names (kept packs,
   * the new packs, the packs that stay, cruft packs when the midx must contain them) given the
   * chain kept below the new layer. The new layer also takes those of them that layer of the
   * chain does not name, so its bitmap can close over them (2.56 leaves them out). Absent, 2.56.
   */
  includedPacks?: (base: MultiPackIndex | undefined) => readonly string[];
  compatibility?: "2.43" | "2.56";
  environment?: GitHostEnvironment;
  objectFormat?: ObjectFormat;
}

/** A refusal of the incremental midx write, with git's lines (the repack then fails). */
export class IncrementalMidxError extends Error {
  constructor(readonly lines: readonly string[]) {
    super(lines.join("\n"));
    this.name = "IncrementalMidxError";
  }
}

type Step =
  | { type: "copy"; midx: MultiPackIndex; csum?: string }
  | { type: "write"; packs: { name: string; preferred: boolean }[]; objects: number; csum?: string }
  | { type: "compact"; from: MultiPackIndex; to: MultiPackIndex; csum?: string };

/** midx_compaction_step_base: the layer a step's result is (the next step's base). */
function stepBase(step: Step): string {
  if (step.type === "copy") return step.midx.checksum;
  if (step.type === "compact") return step.to.checksum;
  throw new Error("BUG: cannot use WRITE step as a base");
}

/** git's write_midx_incremental. Returns the checksums of the chain written, oldest first. */
export async function writeIncrementalMidx(
  options: WriteIncrementalMidxOptions,
): Promise<string[]> {
  const { files } = options;
  const gitDir = options.gitDir ?? ".git";
  const packDir = joinPath(gitDir, "objects", "pack");
  const atomic = atomicFilesOver(files, packDir);
  const lock = joinPath(MIDX_CHAIN_DIR, `${MIDX_CHAIN_FILE}.lock`);
  if (!(await atomic.createExclusive(lock, new Uint8Array(0))))
    throw new IncrementalMidxError([`fatal: Unable to create '${packDir}/${lock}': File exists.`]);
  try {
    const loaded = await loadMultiPackIndex(files, packDir, {
      ...(options.objectFormat ? { objectFormat: options.objectFormat } : {}),
    });
    const tip = loaded.midx;
    const steps = options.geometry
      ? await compactionPlan(options, tip, packDir)
      : appendPlan(options, tip);
    const common = {
      files,
      gitDir,
      ...(options.compatibility ? { compatibility: options.compatibility } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.bitmap ? { bitmap: true } : {}),
    };
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] as Step;
      const next = steps[i + 1];
      const base = next ? stepBase(next) : undefined;
      let result: { exitCode: number; stderr: string[]; written?: string } | undefined;
      if (step.type === "copy") step.csum = step.midx.checksum;
      else if (step.type === "write") {
        if (step.packs.length === 0)
          throw new IncrementalMidxError([
            "error: no packs to write MIDX during compaction",
            `error: unable to execute compaction step ${i}`,
          ]);
        // the last pack marked preferred wins
        let preferred: string | undefined;
        for (const p of step.packs) if (p.preferred) preferred = p.name;
        result = await multiPackIndexWrite({
          ...common,
          incremental: true,
          writeChainFile: false,
          base: base ?? "none",
          // read_packs_from_stdin sorts the list
          stdinPacks: step.packs.map((p) => p.name).sort(),
          ...(preferred ? { preferredPack: preferred.replace(/\.idx$/, ".pack") } : {}),
          ...(options.includedPacks ? { emptyWritesNothing: true } : {}),
        });
      } else {
        result = await multiPackIndexCompact({
          ...common,
          incremental: true,
          writeChainFile: false,
          from: step.from.checksum,
          to: step.to.checksum,
        });
      }
      if (result) {
        if (result.exitCode !== 0 || !result.written)
          throw new IncrementalMidxError([
            ...result.stderr,
            ...(step.type === "write" && result.exitCode === 0
              ? ["error: expected exactly one line during MIDX write, got: 0"]
              : []),
            `error: unable to execute compaction step ${i}`,
          ]);
        step.csum = result.written;
      }
    }
    const hashes = steps.map((s) => s.csum as string).reverse();
    await atomic.write(lock, new TextEncoder().encode(hashes.map((h) => `${h}\n`).join("")));
    await atomic.replace(lock, joinPath(MIDX_CHAIN_DIR, MIDX_CHAIN_FILE));
    await clearIncrementalMultiPackIndex(files, packDir, hashes);
    return hashes;
  } catch (e) {
    await atomic.remove(lock).catch(() => false);
    throw e;
  }
}

/**
 * repack_make_midx_append_plan: a WRITE of the new packs (git master: of the included packs the
 * chain does not name), then every layer copied.
 */
function appendPlan(options: WriteIncrementalMidxOptions, tip?: MultiPackIndex): Step[] {
  const steps: Step[] = [];
  const names = options.includedPacks
    ? [...new Set(options.includedPacks(tip))].sort().filter((n) => !tip?.containsPack(n))
    : options.names.map((id) => `pack-${id}.idx`);
  if (names.length > 0)
    steps.push({
      type: "write",
      packs: names.map((name) => ({ name, preferred: false })),
      objects: 0,
    });
  for (let m = tip; m; m = m.base) steps.push({ type: "copy", midx: m });
  return steps;
}

/** midx_preferred_pack: the pack of the layer's first object in pseudo-pack order (`RIDX`). */
function preferredPackOf(m: MultiPackIndex): number | undefined {
  const first = m.revIndex?.[0];
  return first === undefined ? undefined : m.packIntIdAt(first);
}

/** repack_make_midx_compaction_plan. */
async function compactionPlan(
  options: WriteIncrementalMidxOptions,
  tip: MultiPackIndex | undefined,
  packDir: string,
): Promise<Step[]> {
  const geometry = options.geometry as IncrementalMidxGeometry;
  const factor = options.splitFactor ?? 2;
  const fail = (line: string) =>
    new IncrementalMidxError([line, "error: unable to generate compaction plan"]);
  // every pack of the chain must load (prepare_midx_pack)
  if (tip)
    for (let id = 0; id < tip.numPacks + tip.numPacksInBase; id++) {
      const name = tip.packNameAt(id).replace(/\.idx$/, ".pack");
      if ((await options.files.stats(joinPath(packDir, name)))?.kind !== "file")
        throw fail(`error: could not load pack ${id} from MIDX`);
    }
  const steps: Step[] = [];
  // the first layer is always new: the fresh packs, the unmodified packs of a rewritten tip
  const write: Step & { type: "write" } = { type: "write", packs: [], objects: 0 };
  for (const id of options.names) write.packs.push({ name: `pack-${id}.idx`, preferred: false });
  for (let i = 0; i < geometry.split; i++)
    write.objects += (geometry.packs[i] as IncrementalMidxGeometryPack).count;
  for (let i = geometry.split; i < geometry.packs.length; i++) {
    const p = geometry.packs[i] as IncrementalMidxGeometryPack;
    if (p.midx && !geometry.tipRewritten) continue;
    write.packs.push({
      name: `${p.name}.idx`,
      preferred: p.midx || i === geometry.packs.length - 1,
    });
    write.objects += p.count;
  }
  let m = tip;
  if (geometry.tipRewritten) m = m?.base;
  // git master's midx_compaction_step_include_packs, before the absorption: the included packs
  // the new layer and the chain kept below it lack, their objects counted toward the merging
  // condition
  if (options.includedPacks) {
    const have = new Set(write.packs.map((p) => p.name));
    for (const name of [...new Set(options.includedPacks(m))].sort()) {
      if (have.has(name) || m?.containsPack(name)) continue;
      const count = await idxObjectCount(options.files, joinPath(packDir, name));
      if (count === undefined) throw fail(`error: cannot open index for ${packDir}/${name}`);
      have.add(name);
      write.packs.push({ name, preferred: false });
      write.objects += count;
    }
  }
  // absorb old layers while the merging condition holds
  while (m) {
    if (write.objects < Math.floor(m.numObjects / factor)) break;
    const preferred = preferredPackOf(m);
    if (preferred === undefined)
      throw fail(`error: could not find preferred pack for MIDX ${m.checksum}`);
    for (let i = 0; i < m.numPacks; i++) {
      const id = i + m.numPacksInBase;
      write.packs.push({ name: m.packNameAt(id), preferred: id === preferred });
    }
    write.objects += m.numObjects;
    m = m.base;
  }
  if (write.packs.length > 0) steps.push(write);
  // the rest of the chain: runs of adjacent layers compacted, the others copied
  while (m) {
    let next: MultiPackIndex = m;
    let objects = 0;
    for (;;) {
      const proposed = objects + next.numObjects;
      if (!next.base) {
        objects = proposed;
        break;
      }
      if (proposed < Math.floor(next.base.numObjects / factor)) break;
      objects = proposed;
      next = next.base;
    }
    steps.push(next === m ? { type: "copy", midx: m } : { type: "compact", from: next, to: m });
    m = next.base;
  }
  return steps;
}

/** A pack index's object count (its last fan-out entry; version 2 after its 8-byte header). */
async function idxObjectCount(files: FilesApi, path: string): Promise<number | undefined> {
  const head = new Uint8Array(8 + 256 * 4);
  let n = 0;
  try {
    for await (const chunk of files.read(path, { start: 0, length: head.length })) {
      head.set(chunk.subarray(0, head.length - n), n);
      n += Math.min(chunk.length, head.length - n);
      if (n >= head.length) break;
    }
  } catch {
    return undefined;
  }
  const view = new DataView(head.buffer);
  const v2 = n >= 8 && view.getUint32(0) === 0xff744f63;
  const at = (v2 ? 8 : 0) + 255 * 4;
  return n >= at + 4 ? view.getUint32(at) : undefined;
}
