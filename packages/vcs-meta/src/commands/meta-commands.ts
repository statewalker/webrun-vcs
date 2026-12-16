import type { Git } from "@statewalker/vcs-commands";
import type { History, ObjectId } from "@statewalker/vcs-core";

import {
  type MaterializeMetaResult,
  type MetaChange,
  type MetaIdentity,
  type MetaRefNames,
  materializeMeta,
  metaRefNames,
  readMetaRef,
  rebaseMetaOnRemote,
  resolveMetaRef,
  serializeMeta,
} from "../exchange/index.js";
import {
  addMetaSetMember,
  formatMetaTarget,
  getMetaValues,
  type MetaEditContext,
  type MetaState,
  type MetaTarget,
  metaTargetBasePath,
  parseMetaTarget,
  plainMetaValue,
  popMetaList,
  pushMetaList,
  removeMetaKey,
  removeMetaListEntry,
  removeMetaSetMember,
  setMetaString,
} from "../format/index.js";
import { MetaConfig } from "./meta-config.js";

/**
 * A metadata command refused (no metadata remote, nothing to push, a failed push, a pull from
 * a remote without `refs/<ns>/main`).
 */
export class MetaCommandError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MetaCommandError";
  }
}

export interface MetaCommandsOptions {
  /** `meta.namespace` by default, else `meta`. */
  namespace?: string;
  /** Who serializes: `user.name`/`user.email` by default, `unknown` for a missing one. */
  who?: MetaIdentity;
  /** The clock in milliseconds (default `Date.now`). */
  now?: () => number;
  /** Push attempts before giving up (the reference CLI's `MAX_RETRIES`, 5). */
  maxPushAttempts?: number;
}

/** A configured metadata remote (`remote.<name>.meta = true`). */
export interface MetaRemote {
  name: string;
  url: string;
}

export interface MetaPushResult {
  remote: string;
  /** The remote already had the local metadata commit. */
  upToDate: boolean;
  /** The commit pushed to `refs/<ns>/main`. */
  commit: ObjectId;
  /** How many attempts it took (each rejection fetches and merges once). */
  attempts: number;
}

export interface MetaPullResult {
  remote: string;
  /** The fetched head, if the remote has one. */
  remoteHead?: ObjectId;
  materialize: MaterializeMetaResult;
}

export type MetaGetResult = Array<{ key: string; value: string | string[] }>;

const DEFAULT_ATTEMPTS = 5;

interface PendingEdits {
  commit: ObjectId | undefined;
  state: MetaState;
  changes: MetaChange[];
  dirty: Set<string>;
}

/**
 * git-meta's commands over a {@link Git} facade, after the reference `git meta` CLI: each edit
 * reads `refs/<ns>/local/main`, changes it and commits it at once (there is no local index),
 * and `push`/`pull`/`sync` exchange `refs/<ns>/main` with a metadata remote.
 *
 * @example
 * ```typescript
 * const meta = gitMeta(git);
 * await meta.remoteAdd("https://example.com/project-meta.git");
 * await meta.set("commit:HEAD", "agent:model", "claude-4.6");
 * await meta.listPush("branch:main", "review:comments", "looks good");
 * await meta.sync();
 * console.log(await meta.get("commit:HEAD"));
 * ```
 */
export class MetaCommands {
  private namespaceCache?: string;
  private whoCache?: MetaIdentity;
  private pending?: PendingEdits;

  constructor(
    private readonly git: Git,
    private readonly options: MetaCommandsOptions = {},
  ) {}

  private get history(): History {
    const history = this.git.history;
    if (!history) throw new MetaCommandError("the working copy has no history");
    return history;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private get config(): MetaConfig {
    return new MetaConfig(this.git.workingCopy);
  }

  private async configValue(key: string): Promise<string | undefined> {
    return this.config.get(key);
  }

  /** The metadata namespace: the option, else `meta.namespace`, else `meta`. */
  async namespace(): Promise<string> {
    this.namespaceCache ??=
      this.options.namespace ?? (await this.configValue("meta.namespace")) ?? "meta";
    return this.namespaceCache;
  }

  async refNames(): Promise<MetaRefNames> {
    return metaRefNames(await this.namespace());
  }

  private async who(): Promise<MetaIdentity> {
    this.whoCache ??= this.options.who ?? {
      name: (await this.configValue("user.name")) ?? "unknown",
      email: (await this.configValue("user.email")) ?? "unknown",
    };
    return this.whoCache;
  }

  /**
   * Parses a target, resolving a commit value shorter than a full id as a revision
   * (`commit:HEAD`, `commit:abc123`) as the reference CLI does.
   */
  async resolveTarget(target: string | MetaTarget): Promise<MetaTarget> {
    const parsed = typeof target === "string" ? parseMetaTarget(target) : target;
    if (parsed.type !== "commit" || parsed.value.length >= 40) return parsed;
    const { objectId } = await this.git.revParse().setRevision(`${parsed.value}^{commit}`).call();
    if (!objectId) throw new MetaCommandError(`cannot resolve commit: ${parsed.value}`);
    return { type: "commit", value: objectId };
  }

  /** The local metadata state (`refs/<ns>/local/main`). */
  async state(): Promise<MetaState> {
    return (await readMetaRef(this.history, (await this.refNames()).local)).state;
  }

  /**
   * Applies one edit to the local state and commits it (serialize): nothing is committed
   * when the tree does not change.
   */
  async edit(
    target: string | MetaTarget,
    key: string,
    op: MetaChange["op"],
    apply: (state: MetaState, target: MetaTarget, ctx: MetaEditContext) => unknown,
  ): Promise<ObjectId | undefined> {
    const resolved = await this.resolveTarget(target);
    const who = await this.who();
    const now = this.now();
    const own = this.pending === undefined;
    const pending = this.pending ?? (await this.startPending());
    // an edit that changed nothing (`rm` of a key not set) is no change, as the reference
    // CLI's store logs none
    if (apply(pending.state, resolved, { email: who.email, now }) === false) {
      return own ? this.commitPending(pending) : undefined;
    }
    pending.changes.push({
      op: op === "M" && !pending.commit ? "A" : op,
      target: formatMetaTarget(resolved),
      key,
    });
    pending.dirty.add(metaTargetBasePath(resolved));
    return own ? this.commitPending(pending) : undefined;
  }

  private async startPending(): Promise<PendingEdits> {
    const { commit, state } = await readMetaRef(this.history, (await this.refNames()).local);
    return { commit, state, changes: [], dirty: new Set() };
  }

  private async commitPending(pending: PendingEdits): Promise<ObjectId | undefined> {
    if (pending.changes.length === 0) return undefined;
    return serializeMeta(this.history, {
      ref: (await this.refNames()).local,
      state: pending.state,
      expected: pending.commit,
      dirtyBasePaths: pending.dirty,
      changes: pending.changes,
      who: await this.who(),
      now: this.now(),
    });
  }

  /**
   * Runs several edits as one serialize commit, as the reference CLI commits every change made
   * since its last serialize together (one `A`/`M`/`D` line each). Nothing is committed when
   * `body` throws. Edits of this instance made concurrently with a batch join it.
   *
   * @example
   * ```typescript
   * await meta.batch(async (m) => {
   *   await m.set("project", "owner", "alice");
   *   await m.rm("project", "old-owner");
   * });
   * ```
   */
  async batch(body: (meta: MetaCommands) => Promise<void>): Promise<ObjectId | undefined> {
    if (this.pending) {
      await body(this);
      return undefined;
    }
    const pending = await this.startPending();
    this.pending = pending;
    try {
      await body(this);
    } finally {
      this.pending = undefined;
    }
    return this.commitPending(pending);
  }

  /** `git meta set <target> <key> <value>` */
  set(target: string | MetaTarget, key: string, value: string) {
    return this.edit(target, key, "M", (s, t) => setMetaString(s, t, key, value));
  }

  /** `git meta rm <target> <key>`: false when the key was not set. */
  async rm(target: string | MetaTarget, key: string): Promise<boolean> {
    let removed = false;
    await this.edit(target, key, "D", (s, t, ctx) => {
      removed = removeMetaKey(s, t, key, ctx);
      return removed;
    });
    return removed;
  }

  /** `git meta list:push <target> <key> <value>` */
  listPush(target: string | MetaTarget, key: string, value: string | readonly string[]) {
    return this.edit(target, key, "M", (s, t, ctx) => pushMetaList(s, t, key, value, ctx));
  }

  /** `git meta list:pop <target> <key> <value>` */
  listPop(target: string | MetaTarget, key: string, value: string) {
    return this.edit(target, key, "M", (s, t) => popMetaList(s, t, key, value));
  }

  /** Removes the list entry at `index`, recording its tombstone. */
  listRemove(target: string | MetaTarget, key: string, index: number) {
    return this.edit(target, key, "M", (s, t, ctx) => removeMetaListEntry(s, t, key, index, ctx));
  }

  /** `git meta set:add <target> <key> <value>` */
  setAdd(target: string | MetaTarget, key: string, member: string) {
    return this.edit(target, key, "M", (s, t) => addMetaSetMember(s, t, key, member));
  }

  /** `git meta set:rm <target> <key> <value>` */
  setRm(target: string | MetaTarget, key: string, member: string) {
    return this.edit(target, key, "M", (s, t) => removeMetaSetMember(s, t, key, member));
  }

  /**
   * `git meta get <target> [<key>]`: every key of the target, the key, or the keys under it;
   * lists in order, sets sorted.
   */
  async get(target: string | MetaTarget, key?: string): Promise<MetaGetResult> {
    const resolved = await this.resolveTarget(target);
    return getMetaValues(await this.state(), resolved, key).map((e) => ({
      key: e.key,
      value: plainMetaValue(e.value),
    }));
  }

  // ============ Remotes ============

  /** The configured metadata remotes, in configuration order. */
  async remotes(): Promise<MetaRemote[]> {
    const config = this.config;
    const out: MetaRemote[] = [];
    for (const name of config.subsections("remote")) {
      const url = config.get(`remote.${name}.url`);
      if (url !== undefined && config.bool(`remote.${name}.meta`)) out.push({ name, url });
    }
    return out;
  }

  /**
   * `git meta remote add <url> [--name <name>]`: configures `remote.<name>.url`, the fetch
   * refspec `+refs/<ns>/main:refs/<ns>/remotes/main` and `remote.<name>.meta = true`.
   * Unlike the reference CLI it does not mark the remote a blobless promisor remote: the
   * metadata is fetched whole.
   */
  async remoteAdd(url: string, name = "meta"): Promise<MetaRemote> {
    if ((await this.configValue(`remote.${name}.url`)) !== undefined) {
      throw new MetaCommandError(`remote '${name}' already exists`);
    }
    const ns = await this.namespace();
    const names = metaRefNames(ns);
    const entries: Array<[string, string]> = [
      [`remote.${name}.url`, url],
      [`remote.${name}.fetch`, `+${names.remote}:${names.tracking}`],
      [`remote.${name}.meta`, "true"],
    ];
    if (this.options.namespace !== undefined) entries.push([`remote.${name}.metanamespace`, ns]);
    await this.config.set(entries);
    return { name, url };
  }

  /**
   * `git meta remote remove <name>`: refuses a remote that is not a metadata remote, unsets
   * only the keys `remoteAdd` (or the reference CLI) writes and deletes the tracking refs under
   * `refs/<ns>/remotes/`. Unlike the reference CLI it keeps `refs/<ns>/local/*`: without a
   * local index that ref is the local metadata itself.
   *
   * @returns the tracking refs deleted
   */
  async remoteRemove(name: string): Promise<string[]> {
    const config = this.config;
    if (!config.bool(`remote.${name}.meta`)) {
      throw new MetaCommandError(`'${name}' is not a metadata remote (no meta = true)`);
    }
    await config.unset(
      ["url", "fetch", "meta", "metaside", "promisor", "partialclonefilter", "metanamespace"].map(
        (k) => `remote.${name}.${k}`,
      ),
    );
    const prefix = `refs/${await this.namespace()}/remotes/`;
    const deleted: string[] = [];
    for await (const ref of this.history.refs.list(prefix)) deleted.push(ref.name);
    for (const ref of deleted) await this.history.refs.remove(ref);
    return deleted;
  }

  private async resolveRemote(remote?: string): Promise<string> {
    const remotes = await this.remotes();
    if (remotes.length === 0) throw new MetaCommandError("no metadata remotes configured");
    if (remote === undefined) return remotes[0].name;
    if (!remotes.some((r) => r.name === remote)) {
      throw new MetaCommandError(`metadata remote not found: ${remote}`);
    }
    return remote;
  }

  /**
   * Fetches `refs/<ns>/main` into the tracking ref. A remote without that ref is refused as the
   * reference CLI's pull refuses it: its `git fetch` dies (`couldn't find remote ref`) and the
   * CLI reports `git command failed: git fetch failed: <git's line>` (exit 1).
   */
  private async fetchHead(remote: string, names: MetaRefNames): Promise<ObjectId | undefined> {
    try {
      await this.git
        .fetch()
        .setRemote(remote)
        .setRefSpecs(`+${names.remote}:${names.tracking}`)
        .call();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.startsWith("fatal: couldn't find remote ref ")) {
        throw new MetaCommandError(`git command failed: git fetch failed: ${message}`, {
          cause: error,
        });
      }
      throw error;
    }
    return resolveMetaRef(this.history, names.tracking);
  }

  private async materialize(names: MetaRefNames): Promise<MaterializeMetaResult> {
    return materializeMeta(this.history, {
      localRef: names.local,
      remoteRef: names.tracking,
      who: await this.who(),
      now: this.now(),
    });
  }

  /**
   * `git meta pull [<remote>]`: fetches `refs/<ns>/main` into `refs/<ns>/remotes/main` and
   * materializes it into the local ref (fast-forward or merge). Refused with a
   * {@link MetaCommandError} while the remote has no `refs/<ns>/main`, as the reference CLI
   * refuses it: the first exchange with an empty metadata remote is a {@link push}.
   */
  async pull(remote?: string): Promise<MetaPullResult> {
    const name = await this.resolveRemote(remote);
    const names = await this.refNames();
    const remoteHead = await this.fetchHead(name, names);
    return { remote: name, remoteHead, materialize: await this.materialize(names) };
  }

  /**
   * `git meta push [<remote>]`: rewrites the local commit on top of the last fetched remote
   * head, pushes it to `refs/<ns>/main`, and on a non-fast-forward rejection fetches,
   * merges, rewrites and tries again, up to five attempts in all.
   */
  async push(remote?: string): Promise<MetaPushResult> {
    const name = await this.resolveRemote(remote);
    const names = await this.refNames();
    const attempts = this.options.maxPushAttempts ?? DEFAULT_ATTEMPTS;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const local = await resolveMetaRef(this.history, names.local);
      if (!local) throw new MetaCommandError("nothing to push (no local metadata ref)");
      const tracking = await resolveMetaRef(this.history, names.tracking);
      if (local === tracking) {
        return { remote: name, upToDate: true, commit: local, attempts: attempt };
      }
      const commit = (await rebaseMetaOnRemote(this.history, names.local, names.tracking)) ?? local;
      const result = await this.git
        .push()
        .setRemote(name)
        .setRefSpecs(`${names.local}:${names.remote}`)
        .call();
      const update = result.remoteUpdates.find((u) => u.remoteName === names.remote);
      const status = update?.status;
      if (status === "ok" || status === "up-to-date") {
        await this.history.refs.set(names.tracking, commit);
        return { remote: name, upToDate: status === "up-to-date", commit, attempts: attempt };
      }
      if (status !== "rejected-nonfastforward" && status !== "rejected-remote-changed") {
        throw new MetaCommandError(
          `push failed: ${update?.message ?? status ?? result.messages.join("\n")}`,
        );
      }
      if (attempt === attempts) break;
      await this.fetchHead(name, names);
      await this.materialize(names);
    }
    throw new MetaCommandError(`push failed after ${attempts} attempts`);
  }

  /** `git meta sync [<remote>]`: pull, then push. */
  async sync(remote?: string): Promise<{ pull: MetaPullResult; push: MetaPushResult }> {
    const pull = await this.pull(remote);
    const push = await this.push(pull.remote);
    return { pull, push };
  }
}

/**
 * The git-meta commands of a {@link Git} facade.
 *
 * @example
 * ```typescript
 * await gitMeta(git).set("project", "owner", "platform-team");
 * ```
 */
export function gitMeta(git: Git, options?: MetaCommandsOptions): MetaCommands {
  return new MetaCommands(git, options);
}
