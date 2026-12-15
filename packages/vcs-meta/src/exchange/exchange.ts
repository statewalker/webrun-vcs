import type { History, ObjectId, PersonIdent } from "@statewalker/vcs-core";

import {
  type MetaConflictDecision,
  MetaState,
  readMetaTree,
  threeWayMergeMeta,
  twoWayMergeMeta,
  updateMetaTree,
  writeMetaTree,
} from "../format/index.js";

/** The metadata ref names of a namespace (`meta.namespace`, default `meta`). */
export interface MetaRefNames {
  /** `refs/<ns>/local/main`: the local serialization. */
  local: string;
  /** `refs/<ns>/main`: the ref exchanged with the metadata remote. */
  remote: string;
  /** `refs/<ns>/remotes/main`: where the primary metadata remote's ref is fetched. */
  tracking: string;
}

/**
 * The ref names the reference CLI uses (session.rs, push.rs, pull.rs). Note that the primary
 * remote's tracking ref is `refs/<ns>/remotes/main`, not `refs/<ns>/remotes/<name>/main`
 * (only "side" remotes get the remote's name).
 *
 * @example
 * ```typescript
 * metaRefNames().local; // "refs/meta/local/main"
 * ```
 */
export function metaRefNames(namespace = "meta"): MetaRefNames {
  return {
    local: `refs/${namespace}/local/main`,
    remote: `refs/${namespace}/main`,
    tracking: `refs/${namespace}/remotes/main`,
  };
}

/** The identity serialize and materialize commit as: committer and author alike, zone `+0000`. */
export interface MetaIdentity {
  name: string;
  email: string;
}

function identAt(who: MetaIdentity, nowMs: number): PersonIdent {
  return {
    name: who.name,
    email: who.email,
    timestamp: Math.floor(nowMs / 1000),
    tzOffset: "+0000",
  };
}

/** A metadata ref's commit, tree and state (an empty state when the ref is absent). */
export interface MetaRefState {
  commit?: ObjectId;
  tree?: ObjectId;
  state: MetaState;
}

export async function resolveMetaRef(history: History, ref: string): Promise<ObjectId | undefined> {
  return (await history.refs.resolve(ref))?.objectId;
}

export async function readMetaRef(history: History, ref: string): Promise<MetaRefState> {
  const commit = await resolveMetaRef(history, ref);
  if (!commit) return { state: new MetaState() };
  const tree = await history.commits.getTree(commit);
  if (!tree) throw new Error(`metadata ref ${ref} names no commit: ${commit}`);
  return { commit, tree, state: await readMetaTree(history, tree) };
}

/** A metadata ref moved by someone else between its read and its update. */
export class MetaRefConflictError extends Error {
  constructor(
    readonly ref: string,
    message: string,
  ) {
    super(message);
    this.name = "MetaRefConflictError";
  }
}

async function moveRef(
  history: History,
  ref: string,
  expected: ObjectId | undefined,
  value: ObjectId,
): Promise<void> {
  const result = await history.refs.compareAndSwap(ref, expected, value);
  if (!result.success) {
    throw new MetaRefConflictError(
      ref,
      result.errorMessage ?? `${ref} moved while metadata was being written`,
    );
  }
}

/** One change line of a serialize commit message: `A`, `M` or `D`, the target, the key. */
export interface MetaChange {
  op: "A" | "M" | "D";
  target: string;
  key: string;
}

const MAX_COMMIT_CHANGES = 1000;

/** serialize.rs `build_commit_message`. */
export function metaSerializeMessage(changes: readonly MetaChange[]): string {
  if (changes.length > MAX_COMMIT_CHANGES) {
    return `git-meta: serialize (${changes.length} changes)\n\nchanges-omitted: true\ncount: ${changes.length}`;
  }
  let msg = `git-meta: serialize (${changes.length} changes)\n`;
  for (const c of changes) msg += `\n${c.op}\t${c.target}\t${c.key}`;
  return msg;
}

export interface SerializeMetaOptions {
  ref: string;
  /** The state to write. */
  state: MetaState;
  /** The ref's commit the state was read from (compared and swapped). */
  expected: ObjectId | undefined;
  /**
   * Target base paths (`metaTargetBasePath`) whose subtrees are rewritten; the rest of the
   * existing tree is kept. Absent: the whole tree is written from the state.
   */
  dirtyBasePaths?: ReadonlySet<string>;
  changes: readonly MetaChange[];
  who: MetaIdentity;
  /** Milliseconds since the epoch. */
  now: number;
}

/**
 * Commits a state onto a metadata ref (serialize.rs `run`): nothing when the tree would not
 * change, else one commit whose parent is the ref's commit.
 *
 * @returns the new commit, or undefined when the tree was unchanged
 */
export async function serializeMeta(
  history: History,
  options: SerializeMetaOptions,
): Promise<ObjectId | undefined> {
  const { ref, state, expected } = options;
  // nothing to write and nothing written yet (serialize.rs returns before building a tree)
  if (
    !expected &&
    state.values.size === 0 &&
    state.tombstones.size === 0 &&
    state.setTombstones.size === 0 &&
    state.listTombstones.size === 0
  ) {
    return undefined;
  }
  const parentTree = expected ? await history.commits.getTree(expected) : undefined;
  const tree =
    options.dirtyBasePaths && parentTree
      ? await updateMetaTree(history, parentTree, state, options.dirtyBasePaths)
      : await writeMetaTree(history, state);
  if (parentTree === tree) return undefined;
  const ident = identAt(options.who, options.now);
  const commit = await history.commits.store({
    tree,
    parents: expected ? [expected] : [],
    author: ident,
    committer: ident,
    message: metaSerializeMessage(options.changes),
  });
  await moveRef(history, ref, expected, commit);
  return commit;
}

/** How a remote head was taken (materialize.rs `MaterializeStrategy`). */
export type MetaMaterializeStrategy =
  | "up-to-date"
  | "fast-forward"
  | "three-way-merge"
  | "two-way-merge";

export interface MaterializeMetaResult {
  strategy: MetaMaterializeStrategy;
  conflicts: MetaConflictDecision[];
  /** The local ref's commit afterwards. */
  commit?: ObjectId;
}

/**
 * Takes a fetched metadata head into the local ref (materialize.rs `run`): a fast-forward when
 * the local ref is absent or an ancestor of the remote head; otherwise a merge of the two
 * trees (three-way over their merge base, two-way without one) committed as `materialize`
 * with parents local and remote.
 *
 * @example
 * ```typescript
 * const names = metaRefNames();
 * await materializeMeta(history, { localRef: names.local, remoteRef: names.tracking, who, now });
 * ```
 */
export async function materializeMeta(
  history: History,
  options: { localRef: string; remoteRef: string; who: MetaIdentity; now: number },
): Promise<MaterializeMetaResult> {
  const remote = await resolveMetaRef(history, options.remoteRef);
  const local = await resolveMetaRef(history, options.localRef);
  if (!remote) return { strategy: "up-to-date", conflicts: [], commit: local };
  if (local === remote) return { strategy: "up-to-date", conflicts: [], commit: local };
  const [base] = local ? await history.commits.findMergeBase(local, remote) : [];
  if (!local || base === local) {
    await moveRef(history, options.localRef, local, remote);
    return { strategy: "fast-forward", conflicts: [], commit: remote };
  }
  const localState = (await readMetaRef(history, options.localRef)).state;
  const remoteTree = await history.commits.getTree(remote);
  if (!remoteTree) throw new Error(`metadata head ${remote} names no commit`);
  const remoteState = await readMetaTree(history, remoteTree);
  let merged: ReturnType<typeof twoWayMergeMeta>;
  let strategy: MetaMaterializeStrategy;
  if (base) {
    const baseTree = await history.commits.getTree(base);
    const baseState = baseTree ? await readMetaTree(history, baseTree) : new MetaState();
    merged = threeWayMergeMeta(baseState, localState, remoteState);
    strategy = "three-way-merge";
  } else {
    merged = twoWayMergeMeta(localState, remoteState);
    strategy = "two-way-merge";
  }
  const tree = await writeMetaTree(history, merged.state);
  const ident = identAt(options.who, options.now);
  const commit = await history.commits.store({
    tree,
    parents: [local, remote],
    author: ident,
    committer: ident,
    message: "materialize",
  });
  await moveRef(history, options.localRef, local, commit);
  return { strategy, conflicts: merged.conflicts, commit };
}

/**
 * Rewrites the local metadata commit as one commit on top of the remote head, keeping its
 * tree, message and author (push.rs `rebase_local_on_remote`), so pushed history stays
 * linear. Nothing happens when the local commit already has the remote head as its only
 * parent.
 */
export async function rebaseMetaOnRemote(
  history: History,
  localRef: string,
  remoteRef: string,
): Promise<ObjectId | undefined> {
  const local = await resolveMetaRef(history, localRef);
  const remote = await resolveMetaRef(history, remoteRef);
  if (!local || !remote) return local;
  const commit = await history.commits.load(local);
  if (!commit) throw new Error(`missing commit ${local}`);
  if (commit.parents.length === 1 && commit.parents[0] === remote) return local;
  const rebased = await history.commits.store({
    tree: commit.tree,
    parents: [remote],
    author: commit.author,
    committer: { ...commit.author },
    message: commit.message,
  });
  await moveRef(history, localRef, local, rebased);
  return rebased;
}
