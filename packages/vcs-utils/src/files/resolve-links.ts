/**
 * Symbolic links followed through a FilesApi: the FilesApi never acts through a link itself
 * (a Posix FilesApi reads a link as nothing and stats it as itself), so code that must see a
 * path as `stat(2)`/`open(2)` see it resolves it first, here.
 */

import type { FilesApi, PosixFilesApi } from "./files-api.js";

/**
 * A FilesApi path with every symbolic link on it followed, as `realpath(3)` resolves a host
 * path (the last component too, a dangling link to where it points), through the FilesApi's
 * `lstat`/`readlink`, given without a leading `/`: the physical path the FilesApi can act
 * on. `..` is taken physically, after the links before it. `"loop"` past 40 links (the ELOOP
 * `stat(2)` and `open(2)` fail with), `"outside"` where a link (or `..`) leads beyond the
 * FilesApi's root (an absolute target outside its `rootDirectory`, or any absolute target
 * when it has none). Without `lstat`/`readlink` the path is only normalized.
 *
 * @example
 * ```typescript
 * // /repo/.git -> ../store/repo.git
 * await resolveFilesLinks(files, "/repo/.git/HEAD"); // "store/repo.git/HEAD"
 * ```
 */
export async function resolveFilesLinks(
  files: FilesApi,
  path: string,
): Promise<string | "loop" | "outside"> {
  const resolved = await followFilesLinks(files, path);
  return "path" in resolved ? resolved.path.slice(1) : resolved.error;
}

/** {@link followFilesLinks}'s answer: the physical path, or why there is none. */
export type FollowedFilesPath = { path: string } | { error: "loop" | "outside" };

/**
 * {@link resolveFilesLinks} with an unambiguous answer: `{ path }` (`/`-rooted, so a
 * directory named `loop` or `outside` is no failure), or `{ error }`.
 *
 * @example
 * ```typescript
 * const at = await followFilesLinks(files, "/repo/.git");
 * if ("error" in at) throw new Error(`cannot follow: ${at.error}`);
 * ```
 */
export async function followFilesLinks(files: FilesApi, path: string): Promise<FollowedFilesPath> {
  const posix = files as PosixFilesApi;
  if (!posix.lstat || !posix.readlink) {
    const out: string[] = [];
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return { path: `/${out.join("/")}` };
  }
  const root = (files as { rootDirectory?: string }).rootDirectory?.replace(/\/+$/, "");
  const done: string[] = [];
  const pending = path.split("/");
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift() as string;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (done.length === 0) return { error: "outside" };
      done.pop();
      continue;
    }
    const candidate = [...done, part].join("/");
    const st = await posix.lstat(candidate).catch(() => undefined);
    if (st?.kind !== "symlink") {
      done.push(part);
      continue;
    }
    if (++links > 40) return { error: "loop" };
    const bytes = await posix.readlink(candidate).catch(() => undefined);
    if (!bytes) return { error: "outside" };
    const target = new TextDecoder().decode(bytes);
    if (target.startsWith("/")) {
      if (root === undefined) return { error: "outside" };
      if (root !== "" && target !== root && !target.startsWith(`${root}/`)) {
        return { error: "outside" };
      }
      done.length = 0;
      pending.unshift(...target.slice(root.length).split("/"));
    } else pending.unshift(...target.split("/"));
  }
  return { path: `/${done.join("/")}` };
}

/**
 * {@link resolveFilesLinks} as a path (without a leading `/`), or undefined where it does not
 * resolve (a loop, or a link leading beyond the FilesApi's root).
 */
export async function physicalFilesPath(
  files: FilesApi,
  path: string,
): Promise<string | undefined> {
  const resolved = await followFilesLinks(files, path);
  return "path" in resolved ? resolved.path.slice(1) : undefined;
}

/** The kind of the entry itself at `path` (a link as `symlink`), where the FilesApi tells it. */
export async function lstatKind(files: FilesApi, path: string): Promise<string | undefined> {
  const posix = files as PosixFilesApi;
  if (posix.lstat) return (await posix.lstat(path).catch(() => undefined))?.kind;
  return (await files.stats(path).catch(() => undefined))?.kind;
}
