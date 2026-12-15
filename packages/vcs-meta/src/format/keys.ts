import {
  LIST_VALUE_DIR,
  MetaFormatError,
  type MetaTarget,
  metaTargetBasePath,
  SET_VALUE_DIR,
  STRING_VALUE_BLOB,
  TOMBSTONE_BLOB,
  TOMBSTONE_ROOT,
} from "./targets.js";

/** Checks one `:`-separated segment of a key (types.rs `validate_key_segment`). */
export function validateMetaKeySegment(segment: string): void {
  if (segment.length === 0) throw new MetaFormatError("key segments cannot be empty");
  if (segment === "." || segment === "..") {
    throw new MetaFormatError(`key segment '${segment}' is not allowed`);
  }
  if (segment.includes("/")) {
    throw new MetaFormatError(`key segment '${segment}' must not contain '/'`);
  }
  if (segment.includes("\0")) {
    throw new MetaFormatError(`key segment '${segment}' must not contain null byte`);
  }
  if (segment.startsWith("__")) {
    throw new MetaFormatError(`key segment '${segment}' is reserved`);
  }
}

/**
 * Checks a key as git-meta's `validate_key`: not empty, each `:` segment neither empty, `.`,
 * `..`, nor holding `/` or NUL, nor starting with `__`.
 *
 * @example
 * ```typescript
 * validateMetaKey("agent:model"); // ok
 * validateMetaKey("agent:__value"); // throws MetaFormatError
 * ```
 */
export function validateMetaKey(key: string): void {
  if (key.length === 0) throw new MetaFormatError("key cannot be empty");
  for (const segment of key.split(":")) validateMetaKeySegment(segment);
}

/** A key's tree path segments: `agent:model` is `agent/model`. */
export function metaKeyPath(target: MetaTarget, key: string): string {
  validateMetaKey(key);
  return `${metaTargetBasePath(target)}/${key.split(":").join("/")}`;
}

/** `<base>/<key>/__value`: a string value. */
export function metaStringPath(target: MetaTarget, key: string): string {
  return `${metaKeyPath(target, key)}/${STRING_VALUE_BLOB}`;
}

/** `<base>/<key>/__list`: the directory of a list's entries. */
export function metaListDirPath(target: MetaTarget, key: string): string {
  return `${metaKeyPath(target, key)}/${LIST_VALUE_DIR}`;
}

/** `<base>/<key>/__set`: the directory of a set's members. */
export function metaSetDirPath(target: MetaTarget, key: string): string {
  return `${metaKeyPath(target, key)}/${SET_VALUE_DIR}`;
}

/** `<base>/__tombstones/<key>/__deleted`: a whole-key tombstone. */
export function metaTombstonePath(target: MetaTarget, key: string): string {
  validateMetaKey(key);
  return `${metaTargetBasePath(target)}/${TOMBSTONE_ROOT}/${key.split(":").join("/")}/${TOMBSTONE_BLOB}`;
}

/**
 * `<base>/<key>/__list/__tombstones/<entry>`: a list entry's tombstone, where the reference CLI
 * writes it (the spec's `<key>/__tombstones/<entry>/__deleted` is not what it reads).
 */
export function metaListEntryTombstonePath(target: MetaTarget, key: string, entry: string): string {
  return `${metaListDirPath(target, key)}/${TOMBSTONE_ROOT}/${entry}`;
}

/** `<base>/<key>/__tombstones/<member-id>`: a set member's tombstone. */
export function metaSetMemberTombstonePath(
  target: MetaTarget,
  key: string,
  memberId: string,
): string {
  return `${metaKeyPath(target, key)}/${TOMBSTONE_ROOT}/${memberId}`;
}
