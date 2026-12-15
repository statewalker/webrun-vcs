import { sha1Of } from "@statewalker/vcs-utils/hash/hasher";
import { bytesToHex } from "@statewalker/vcs-utils/hash/utils";

/** The kinds of object metadata attaches to (git-meta's `TargetType`). */
export type MetaTargetType = "commit" | "change-id" | "branch" | "path" | "project";

export const META_TARGET_TYPES: readonly MetaTargetType[] = [
  "commit",
  "change-id",
  "branch",
  "path",
  "project",
];

/**
 * What a metadata value is attached to: a target type and, for every type but `project`, a
 * value (a commit id, a change id, a branch name or id, a path).
 *
 * @example
 * ```typescript
 * const target = parseMetaTarget("path:src/main.rs"); // { type: "path", value: "src/main.rs" }
 * formatMetaTarget(target); // "path:src/main.rs"
 * ```
 */
export interface MetaTarget {
  type: MetaTargetType;
  /** The target value; `""` for `project`. */
  value: string;
}

/** Reserved tree entry names (types.rs). */
export const STRING_VALUE_BLOB = "__value";
export const LIST_VALUE_DIR = "__list";
export const SET_VALUE_DIR = "__set";
export const TOMBSTONE_ROOT = "__tombstones";
export const TOMBSTONE_BLOB = "__deleted";
export const PATH_TARGET_SEPARATOR = "__target__";

const encoder = new TextEncoder();

/** A target or key git-meta refuses, with the reference CLI's reason. */
export class MetaFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaFormatError";
  }
}

export function isMetaTargetType(value: string): value is MetaTargetType {
  return (META_TARGET_TYPES as readonly string[]).includes(value);
}

/**
 * Parses `type:value` (or `project`) as git-meta's `Target::parse`: only the first colon
 * splits, and a value shorter than three characters is refused. A commit value is taken as
 * given; resolving an abbreviated id is the caller's.
 */
export function parseMetaTarget(text: string): MetaTarget {
  if (text === "project") return { type: "project", value: "" };
  const colon = text.indexOf(":");
  if (colon < 0) {
    throw new MetaFormatError("target must be in type:value format (e.g. commit:abc123)");
  }
  const type = text.slice(0, colon);
  const value = text.slice(colon + 1);
  if (!isMetaTargetType(type)) throw new MetaFormatError(`unknown target type: ${type}`);
  if (type === "project") return { type, value: "" };
  if (encoder.encode(value).length < 3) {
    throw new MetaFormatError(`target value must be at least 3 characters, got: ${value}`);
  }
  return { type, value };
}

export function formatMetaTarget(target: MetaTarget): string {
  return target.type === "project" ? "project" : `${target.type}:${target.value}`;
}

/** The hex SHA-1 of the bytes of `text` (no git header). */
export function sha1HexOf(text: string): string {
  return bytesToHex(sha1Of(encoder.encode(text)));
}

/**
 * The fanout directory of a `branch` or `change-id` target: the first two hex digits of the
 * SHA-1 of its value (tree_paths.rs `value_shard_prefix`).
 */
export function valueShardPrefix(value: string): string {
  return sha1HexOf(value).slice(0, 2);
}

/** A path target's segment, `~`-escaped when it starts with `__` or `~`. */
export function escapePathTargetSegment(segment: string): string {
  return segment.startsWith("~") || segment.startsWith("__") ? `~${segment}` : segment;
}

export function encodePathTargetValue(value: string): string {
  return value.split("/").map(escapePathTargetSegment).join("/");
}

/** The reverse of {@link encodePathTargetValue}: one leading `~` dropped from each segment. */
export function decodePathTargetSegments(segments: readonly string[]): string {
  if (segments.length === 0) {
    throw new MetaFormatError("path target must include at least one segment");
  }
  return segments.map((s) => (s.startsWith("~") ? s.slice(1) : s)).join("/");
}

/**
 * The tree path a target's keys live under (tree_paths.rs `tree_base_path`).
 *
 * @example
 * ```typescript
 * metaTargetBasePath({ type: "commit", value: "13a7d2..." }); // "commit/13/13a7d2..."
 * metaTargetBasePath({ type: "path", value: "src/__gen" }); // "path/src/~__gen/__target__"
 * ```
 */
export function metaTargetBasePath(target: MetaTarget): string {
  switch (target.type) {
    case "project":
      return "project";
    case "commit":
      return `commit/${target.value.slice(0, 2)}/${target.value}`;
    case "path":
      return `path/${encodePathTargetValue(target.value)}/${PATH_TARGET_SEPARATOR}`;
    default:
      return `${target.type}/${valueShardPrefix(target.value)}/${target.value}`;
  }
}
