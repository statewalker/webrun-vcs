import type { FilesApi, RawStorage } from "@statewalker/vcs-core";
import { dirname, joinPath, noteObjectRemoved } from "@statewalker/vcs-core";
import { deflate, inflate, slice } from "@statewalker/vcs-utils";
import type { PosixFilesApi } from "@statewalker/vcs-utils/files";

/**
 * Options for FileRawStorage
 */
export interface FileRawStorageOptions {
  /**
   * Whether to compress content with zlib before writing to disk.
   *
   * When true, content is ZLIB-deflated on store() and ZLIB-inflated on load().
   * This matches Git's on-disk format for loose objects.
   *
   * Default: true (for backward compatibility with existing Git repos)
   */
  compress?: boolean;
}

/**
 * File-based RawStorage with Git loose object structure
 *
 * Objects are stored in a two-level directory structure:
 * - First 2 characters of key -> directory name
 * - Remaining characters -> filename
 *
 * Example: key "abc123..." is stored at "basePath/ab/c123..."
 *
 * When compress is enabled (default), content is zlib-compressed on disk,
 * matching Git's standard loose object format.
 */
/** A loose entry as the listing reported it. */
interface ListedEntry {
  kind: "file" | "directory";
  size?: number;
  lastModified?: number;
}

/**
 * One listing of the objects directory, kept for a run (see
 * {@link FileRawStorage.withCachedListing}): the fan-out directories by name, each with every
 * entry the listing found in it (object files, `tmp_obj_*`, anything else), updated by the
 * run's own stores and removes.
 */
type Listing = Map<string, Map<string, ListedEntry>>;

export class FileRawStorage implements RawStorage {
  private readonly compress: boolean;
  /** {@link withCachedListing}'s listing: absent until first listed, never on a plain instance */
  private listing: Listing | undefined;
  private readonly cachesListing: boolean;

  constructor(
    private readonly files: FilesApi,
    private readonly basePath: string,
    options?: FileRawStorageOptions & {
      /** keep the first listing for this instance's life ({@link withCachedListing}) */
      cachedListing?: boolean;
    },
  ) {
    this.compress = options?.compress ?? true;
    this.cachesListing = options?.cachedListing ?? false;
  }

  /**
   * The same storage, listed once for a run (one gc): `entries`, `keys` and `keysWithPrefix`
   * read the first listing again, updated by this instance's own `store` and `remove` (and
   * {@link noteStored} for objects written beside it), so the 256 fan-out directories are read
   * once rather than once per step. What another writer adds meanwhile is not seen: a run that
   * only removes what it listed (gc's prune and prune-packed) then leaves it alone, which is
   * what a run started before that write would do. Reads (`load`, `has`, `size`) still ask the
   * FilesApi.
   */
  withCachedListing(): FileRawStorage {
    return new FileRawStorage(this.files, this.basePath, {
      compress: this.compress,
      cachedListing: true,
    });
  }

  /**
   * Records an object written into this storage's directories by another writer (gc's
   * `--unpack-unreachable` stages its loose files through the staging store), so a cached
   * listing lists it. Its size and time are unknown: readers stat it.
   */
  noteStored(key: string): void {
    if (!this.listing) return;
    this.listed(key.slice(0, 2)).set(key.slice(2), { kind: "file" });
  }

  /** The cached fan-out directory `name`, made when missing. */
  private listed(name: string): Map<string, ListedEntry> {
    const listing = this.listing as Listing;
    let dir = listing.get(name);
    if (!dir) {
      dir = new Map();
      listing.set(name, dir);
    }
    return dir;
  }

  private getPath(key: string): string {
    const prefix = key.substring(0, 2);
    const suffix = key.substring(2);
    return joinPath(this.basePath, prefix, suffix);
  }

  async store(key: string, content: AsyncIterable<Uint8Array>): Promise<void> {
    const path = this.getPath(key);
    const dir = dirname(path);
    await this.files.mkdir(dir);
    if (this.compress) {
      await this.files.write(path, deflate(content, { raw: false }));
    } else {
      await this.files.write(path, content);
    }
    if (this.listing) this.listed(key.slice(0, 2)).set(key.slice(2), { kind: "file" });
  }

  async *load(key: string, options?: { start?: number; end?: number }): AsyncIterable<Uint8Array> {
    const path = this.getPath(key);
    const stats = await this.files.stats(path);
    if (!stats) {
      throw new Error(`Key not found: ${key}`);
    }

    if (this.compress) {
      const decompressed = inflate(this.files.read(path), { raw: false });
      if (options?.start !== undefined || options?.end !== undefined) {
        const start = options.start ?? 0;
        const length = options.end !== undefined ? options.end - start : undefined;
        yield* slice(decompressed, start, length);
      } else {
        yield* decompressed;
      }
    } else if (options?.start !== undefined || options?.end !== undefined) {
      const start = options.start ?? 0;
      const end = options.end ?? stats.size ?? Infinity;
      yield* this.files.read(path, {
        start,
        length: end - start,
      });
    } else {
      yield* this.files.read(path);
    }
  }

  async has(key: string): Promise<boolean> {
    const path = this.getPath(key);
    const stats = await this.files.stats(path);
    return stats !== undefined && stats !== null;
  }

  async remove(key: string): Promise<boolean> {
    const path = this.getPath(key);
    // FilesApi.remove reports an absent file: no stats first (gc removes every packed loose
    // object through here, one call each on a slow FilesApi)
    let removed: boolean;
    try {
      removed = await this.files.remove(path);
    } catch {
      return false;
    }
    if (this.listing) this.listing.get(key.slice(0, 2))?.delete(key.slice(2));
    if (!removed) return false;
    noteObjectRemoved(key);
    return true;
  }

  /**
   * Removes the fan-out directories of `keys` (`objects/ab`) that are empty (rmdir: anything
   * left in one keeps it), as git's prune-packed does after emptying them. With a cached
   * listing, a directory still holding a listed entry is left without a call, and an empty one
   * is removed through the FilesApi's `rmdir` where it has one (never recursive: an entry
   * written meanwhile keeps the directory); without `rmdir` it is listed again first.
   */
  async removeEmptyDirectories(keys: Iterable<string>): Promise<void> {
    const dirs = new Set<string>();
    for (const key of keys) dirs.add(key.slice(0, 2));
    const rmdir = (this.files as PosixFilesApi).rmdir?.bind(this.files);
    for (const name of dirs) {
      const dir = joinPath(this.basePath, name);
      if (this.listing) {
        const listed = this.listing.get(name);
        if (listed && listed.size > 0) continue;
        if (rmdir) {
          await rmdir(dir).catch(() => false);
          continue;
        }
      } else if ((await this.files.stats(dir))?.kind !== "directory") continue;
      let empty = true;
      for await (const _ of this.files.list(dir)) {
        empty = false;
        break;
      }
      if (empty) await this.files.remove(dir).catch(() => false);
    }
  }

  async *keys(): AsyncIterable<string> {
    for await (const entry of this.entries()) yield entry.key;
  }

  /**
   * The keys with the size and modification time the listing reports (when the FilesApi's
   * `list` gives them): no `stats` per key.
   */
  async *entries(): AsyncIterable<{ key: string; size?: number; lastModified?: number }> {
    if (this.cachesListing) {
      if (!this.listing) this.listing = await this.listAll();
      // a copy: the caller may remove (or store) while it iterates
      for (const [prefix, dir] of [...this.listing])
        for (const [name, e] of [...dir]) if (e.kind === "file") yield entryOf(prefix + name, e);
      return;
    }
    for (const [prefix, dir] of await this.listAll())
      for (const [name, e] of dir) if (e.kind === "file") yield entryOf(prefix + name, e);
  }

  /**
   * Every two-character directory of the base path and its entries (one `list` each). A
   * missing base path or an unreadable directory lists nothing.
   */
  private async listAll(): Promise<Listing> {
    const listing: Listing = new Map();
    try {
      for await (const prefixEntry of this.files.list(this.basePath)) {
        if (prefixEntry.kind !== "directory") continue;
        if (prefixEntry.name.length !== 2) continue;
        if (listing.has(prefixEntry.name)) continue;
        const dir = new Map<string, ListedEntry>();
        listing.set(prefixEntry.name, dir);
        const prefixPath = joinPath(this.basePath, prefixEntry.name);
        try {
          for await (const suffixEntry of this.files.list(prefixPath)) {
            dir.set(suffixEntry.name, {
              kind: suffixEntry.kind,
              ...(suffixEntry.size !== undefined ? { size: suffixEntry.size } : {}),
              ...(suffixEntry.lastModified !== undefined
                ? { lastModified: suffixEntry.lastModified }
                : {}),
            });
          }
        } catch {
          // Skip inaccessible directories
        }
      }
    } catch {
      // Base path doesn't exist
    }
    return listing;
  }

  /** The keys starting with `prefix`: one fan-out directory read once it has two characters. */
  async *keysWithPrefix(prefix: string): AsyncIterable<string> {
    if (prefix.length < 2) {
      for await (const key of this.keys()) if (key.startsWith(prefix)) yield key;
      return;
    }
    const fanout = prefix.slice(0, 2);
    const rest = prefix.slice(2);
    if (this.cachesListing) {
      if (!this.listing) this.listing = await this.listAll();
      for (const [name, e] of [...(this.listing.get(fanout) ?? [])])
        if (e.kind === "file" && name.startsWith(rest)) yield fanout + name;
      return;
    }
    try {
      for await (const entry of this.files.list(joinPath(this.basePath, fanout))) {
        if (entry.kind === "file" && entry.name.startsWith(rest)) yield fanout + entry.name;
      }
    } catch {
      // no such fan-out directory
    }
  }

  async size(key: string): Promise<number> {
    const path = this.getPath(key);
    const stats = await this.files.stats(path);
    return stats?.size ?? -1;
  }
}

function entryOf(
  key: string,
  e: ListedEntry,
): { key: string; size?: number; lastModified?: number } {
  return {
    key,
    ...(e.size !== undefined ? { size: e.size } : {}),
    ...(e.lastModified !== undefined ? { lastModified: e.lastModified } : {}),
  };
}
