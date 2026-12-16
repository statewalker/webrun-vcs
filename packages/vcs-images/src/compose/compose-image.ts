/**
 * An image composed into one read-only `PosixFilesApi` (ADR `app-images-as-git-layers`,
 * section 7; statewalker/webrun-vcs#277, case 2): a `createTreeFilesApi` per layer, stacked
 * with webrun-files' `overlay`, which honours OCI whiteouts.
 */
import { createTreeFilesApi, ReadOnlyFilesError, type TreeFilesApi } from "@statewalker/vcs-core";
import {
  BeyondSymlinkError,
  type FileInfo,
  type FileStats,
  type FilesApi,
  type LinkStats,
  type ListOptions,
  normalizePath,
  type PosixFilesApi,
  type ReadOptions,
} from "@statewalker/vcs-utils/files";
import {
  LayerStack,
  OPAQUE_WHITEOUT,
  overlay,
  WHITEOUT_PREFIX,
} from "@statewalker/webrun-files-composite";
import { type Image, readImage } from "../images/index.js";

/** webrun-files' FilesApi: the same contract as vcs-utils', with `FileInfo` as a union. */
type LayerFilesApi = Parameters<typeof overlay>[0];

import type { ImageHistory } from "../layers/index.js";

/** A composed image: the files of its layers, bottom-up, whiteouts applied. */
export interface ImageFilesApi extends PosixFilesApi {
  /** The image, as `readImage` checked it */
  readonly image: Image;
  lstat(path: string): Promise<LinkStats | undefined>;
  readlink(path: string): Promise<Uint8Array | undefined>;
  /** Refused: `ReadOnlyFilesError` (`EROFS`), as every write */
  chmod(path: string, mode: number): Promise<void>;
  /** Refused: `ReadOnlyFilesError` (`EROFS`), as every write */
  symlink(target: Uint8Array, path: string): Promise<void>;
}

/** Options of {@link composeImage}. */
export interface ComposeImageOptions {
  /** Directories each layer's view keeps in memory (`createTreeFilesApi`'s `cacheSize`) */
  cacheSize?: number;
}

/**
 * Reads and checks the image commit `id` (`readImage`), then composes its layers into one
 * read-only `PosixFilesApi`: an upper layer's file wins over a lower one's, `.wh.<name>` hides
 * `<name>` in the layers below, `.wh..wh..opq` hides everything below in its directory, a
 * non-directory hides what lower layers hold beneath its path, and the markers never show.
 * A path reads only the trees of the layers on its way. `lstat` and `readlink` answer from the
 * layer that shows the path (modes 100644, 100755, 120000, 040000); every write rejects with
 * `ReadOnlyFilesError` (`EROFS`).
 *
 * @example
 * ```typescript
 * const files = await composeImage(history, imageCommit);
 * for await (const chunk of files.read("/app/server.js")) consume(chunk);
 * ```
 */
export async function composeImage(
  history: ImageHistory,
  id: string,
  options: ComposeImageOptions = {},
): Promise<ImageFilesApi> {
  const image = await readImage(history, id);
  const layers: TreeFilesApi[] = [];
  for (const layer of [...image.manifest.layers].reverse()) {
    layers.push(
      await createTreeFilesApi(history, { tree: layer.commit, cacheSize: options.cacheSize }),
    );
  }
  return new ImageFilesApiImpl(image, layers);
}

class ImageFilesApiImpl implements ImageFilesApi {
  readonly refusesBeyondLinks = true;
  readonly pathSeparators = "/";
  private readonly view: FilesApi;
  private readonly stack: LayerStack;

  /** `layers` top first */
  constructor(
    readonly image: Image,
    layers: TreeFilesApi[],
  ) {
    const [top, ...lower] = layers as unknown as [LayerFilesApi, ...LayerFilesApi[]];
    this.view = overlay(top, ...lower) as unknown as FilesApi;
    this.stack = new LayerStack([top, ...lower], {
      whiteoutPrefix: WHITEOUT_PREFIX,
      opaqueNames: [OPAQUE_WHITEOUT],
    });
  }

  // ---- reads ----

  async *read(path: string, options?: ReadOptions): AsyncIterable<Uint8Array> {
    const found = await this.locate(path);
    if (!found) {
      await this.refuseBeneathLink(path);
      throw errno("ENOENT", `no such file, read '${path}'`);
    }
    if (found.stats.kind === "directory") throw errno("EISDIR", `is a directory, read '${path}'`);
    yield* found.layer.read(path, options);
  }

  stats(path: string): Promise<FileStats | undefined> {
    return this.view.stats(path);
  }

  exists(path: string): Promise<boolean> {
    return this.view.exists(path);
  }

  async *list(path: string, options?: ListOptions): AsyncIterable<FileInfo> {
    if (!(await this.view.exists(path))) await this.refuseBeneathLink(path);
    yield* this.view.list(path, options);
  }

  async lstat(path: string): Promise<LinkStats | undefined> {
    const found = await this.locate(path);
    if (!found) {
      await this.refuseBeneathLink(path);
      return undefined;
    }
    return found.layer.lstat(path);
  }

  async readlink(path: string): Promise<Uint8Array | undefined> {
    const found = await this.locate(path);
    if (!found) {
      await this.refuseBeneathLink(path);
      return undefined;
    }
    return found.layer.readlink(path);
  }

  /** The layer showing `path` (whiteouts applied), with its stats. */
  private async locate(
    path: string,
  ): Promise<{ layer: TreeFilesApi; stats: FileStats } | undefined> {
    const found = await this.stack.locate(path);
    return found as unknown as { layer: TreeFilesApi; stats: FileStats } | undefined;
  }

  /**
   * A path that shows nothing may lie beneath a symbolic link of the composed view: the
   * `PosixFilesApi` contract refuses such a path rather than calling it absent.
   */
  private async refuseBeneathLink(path: string): Promise<void> {
    const names = normalizePath(path)
      .split("/")
      .filter((name) => name.length > 0);
    let walked = "";
    for (const name of names.slice(0, -1)) {
      walked = `${walked}/${name}`;
      const found = await this.locate(walked);
      if (!found) return;
      if (found.stats.kind === "directory") continue;
      if ((await found.layer.lstat(walked))?.kind === "symlink") {
        throw new BeyondSymlinkError(normalizePath(path), walked);
      }
      return;
    }
  }

  // ---- writes: all refused ----

  async write(path: string): Promise<void> {
    throw new ReadOnlyFilesError("write", path);
  }
  async mkdir(path: string): Promise<void> {
    throw new ReadOnlyFilesError("mkdir", path);
  }
  async remove(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("remove", path);
  }
  async move(source: string): Promise<boolean> {
    throw new ReadOnlyFilesError("move", source);
  }
  async copy(source: string): Promise<boolean> {
    throw new ReadOnlyFilesError("copy", source);
  }
  async createExclusive(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("createExclusive", path);
  }
  async append(path: string): Promise<void> {
    throw new ReadOnlyFilesError("append", path);
  }
  async touch(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("touch", path);
  }
  async chmod(path: string): Promise<void> {
    throw new ReadOnlyFilesError("chmod", path);
  }
  async symlink(_target: Uint8Array, path: string): Promise<void> {
    throw new ReadOnlyFilesError("symlink", path);
  }
  async rmdir(path: string): Promise<boolean> {
    throw new ReadOnlyFilesError("rmdir", path);
  }
}

function errno(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}
