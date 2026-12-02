/**
 * The `object-format` capability (git's protocol support for SHA-256 repositories): the
 * servers advertise the hash their repository names objects with, the clients read the ids
 * of the advertisement in that hash and refuse to mix formats as git does (connect.c,
 * serve.c, receive-pack.c, fetch-pack.c, send-pack.c).
 *
 * @example
 * ```ts
 * v0ObjectFormatCapabilities(["multi_ack", "ofs-delta"], SHA256_OBJECT_FORMAT);
 * // ["multi_ack", "ofs-delta", "object-format=sha256"]
 * remoteObjectFormat(new Map([["object-format", "sha256"]])).hexLength; // 64
 * ```
 */
import {
  isHexObjectId,
  type ObjectFormat,
  objectFormatByName,
  SHA1_OBJECT_FORMAT,
} from "@statewalker/vcs-utils/hash";

/** The capability's name (`object-format=<name>`). */
export const OBJECT_FORMAT_CAPABILITY = "object-format";

/** A repository's format (its facade's `objectFormat`), SHA-1 when it names none. */
export function formatOf(repository?: { readonly objectFormat?: ObjectFormat }): ObjectFormat {
  return repository?.objectFormat ?? SHA1_OBJECT_FORMAT;
}

/**
 * The v0 capabilities of a repository of `format`: git's upload-pack and receive-pack name
 * `object-format=<hash>` on the first ref line, before `agent=`. A SHA-1 repository's
 * advertisement is left as it is (a client reading no `object-format` assumes SHA-1, git's
 * `GIT_HASH_SHA1_LEGACY`), so are capabilities that name one already.
 */
export function v0ObjectFormatCapabilities(
  capabilities: readonly string[],
  format: ObjectFormat,
): string[] {
  const list = [...capabilities];
  if (format.name === "sha1" || list.some((c) => c.startsWith(`${OBJECT_FORMAT_CAPABILITY}=`))) {
    return list;
  }
  const value = `${OBJECT_FORMAT_CAPABILITY}=${format.name}`;
  const agent = list.findIndex((c) => c.startsWith("agent="));
  if (agent < 0) list.push(value);
  else list.splice(agent, 0, value);
  return list;
}

/**
 * The v2 capabilities of a repository of `format` (serve.c's `object_format_advertise`:
 * `object-format=<hash>`, always): an `object-format=` line already there names the
 * repository's hash; without one a non-SHA-1 repository gets one at the end.
 */
export function v2ObjectFormatCapabilities(
  capabilities: readonly string[],
  format: ObjectFormat,
): string[] {
  const value = `${OBJECT_FORMAT_CAPABILITY}=${format.name}`;
  const at = capabilities.findIndex((c) => c.startsWith(`${OBJECT_FORMAT_CAPABILITY}=`));
  if (at >= 0) return capabilities.map((c, i) => (i === at ? value : c));
  return format.name === "sha1" ? [...capabilities] : [...capabilities, value];
}

/**
 * The hash a server speaks, from its capabilities (v0 first-line capabilities or the v2
 * advertisement): `object-format=<name>`, SHA-1 without one (git's
 * `GIT_HASH_SHA1_LEGACY`). A name git does not know is left to the caller (undefined), as
 * connect.c dies on it in v2 and keeps SHA-1 in v0.
 */
export function remoteObjectFormat(
  capabilities: ReadonlyMap<string, string>,
): ObjectFormat | undefined {
  const name = capabilities.get(OBJECT_FORMAT_CAPABILITY);
  if (name === undefined) return SHA1_OBJECT_FORMAT;
  return objectFormatByName(name);
}

/** Whether `id` is a full lowercase hex id of `format` (git's `get_oid_hex` of its hexsz). */
export function isObjectIdOf(id: string, format: ObjectFormat): boolean {
  return isHexObjectId(id, format);
}

/** Whether `id` is the null id (all zeros) of either format. */
export function isNullId(id: string | undefined): boolean {
  return id !== undefined && (id.length === 40 || id.length === 64) && /^0+$/.test(id);
}

/**
 * git's message when the client's repository and the server name different hashes
 * (connect.c `write_command_and_capabilities`): fetch, and every v2 command after ls-refs.
 */
export function mismatchedAlgorithms(client: ObjectFormat, server: string): string {
  return `mismatched algorithms: client ${client.name}; server ${server}`;
}

/** The agent our servers name (`agent=` of the v0 and v2 advertisements). */
export const SERVER_AGENT = "statewalker-vcs/1.0";

/**
 * git's upload-pack capability string (upload-pack.c's `capabilities`), the order its v0
 * advertisement starts with.
 */
const UPLOAD_PACK_V0_ORDER = [
  "multi_ack",
  "thin-pack",
  "side-band",
  "side-band-64k",
  "ofs-delta",
  "shallow",
  "deepen-since",
  "deepen-not",
  "deepen-relative",
  "no-progress",
  "include-tag",
  "multi_ack_detailed",
  "allow-tip-sha1-in-want",
  "allow-reachable-sha1-in-want",
  "no-done",
  "symref",
  "filter",
  "session-id",
];

/**
 * upload-pack's v0 capabilities as git's `send_ref` writes them on the first ref line: its
 * fixed list, the `allow-*-sha1-in-want` of the want policy, `no-done` (stateless RPC),
 * `symref=`, `filter`, `session-id=`, then `object-format=<hash>` and `agent=` (always, a
 * SHA-1 repository's too). Capabilities git does not know keep their order before
 * `object-format=`.
 *
 * @example
 * ```ts
 * uploadPackV0Capabilities(["multi_ack_detailed", "multi_ack", "symref=HEAD:refs/heads/main"], SHA1);
 * // ["multi_ack", "multi_ack_detailed", "symref=HEAD:refs/heads/main",
 * //  "object-format=sha1", "agent=statewalker-vcs/1.0"]
 * ```
 */
export function uploadPackV0Capabilities(
  capabilities: readonly string[],
  format: ObjectFormat,
): string[] {
  const rank = (c: string) => {
    const at = UPLOAD_PACK_V0_ORDER.indexOf(c.split("=")[0] as string);
    return at < 0 ? UPLOAD_PACK_V0_ORDER.length : at;
  };
  const list = capabilities
    .filter((c) => !c.startsWith(`${OBJECT_FORMAT_CAPABILITY}=`) && !c.startsWith("agent="))
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map(({ c }) => c);
  const named = capabilities.find((c) => c.startsWith(`${OBJECT_FORMAT_CAPABILITY}=`));
  const agent = capabilities.find((c) => c.startsWith("agent="));
  list.push(
    named ?? `${OBJECT_FORMAT_CAPABILITY}=${format.name}`,
    agent ?? `agent=${SERVER_AGENT}`,
  );
  return list;
}

/**
 * git's receive-pack capability order (receive-pack.c's `show_ref`): its fixed
 * `report-status report-status-v2 delete-refs side-band-64k quiet`, then `atomic`,
 * `ofs-delta`, `push-cert=<nonce>`, `push-options`, `session-id=<sid>`.
 */
const RECEIVE_PACK_V0_ORDER = [
  "report-status",
  "report-status-v2",
  "delete-refs",
  "side-band-64k",
  "quiet",
  "atomic",
  "ofs-delta",
  "push-cert",
  "push-options",
  "session-id",
];

/** What {@link receivePackV0Capabilities} adds to the offered capabilities. */
export interface ReceivePackV0Extras {
  /** `receive.certNonceSeed`'s nonce of this advertisement (`push-cert=<nonce>`) */
  pushCertNonce?: string;
  /** `transfer.advertiseSID`'s session id (`session-id=<sid>`) */
  sessionId?: string;
}

/**
 * receive-pack's v0 capabilities as git's `show_ref` writes them on the first ref line (2.43
 * and later alike): the offered ones in git's order (`report-status report-status-v2
 * delete-refs side-band-64k quiet atomic ofs-delta`), `push-cert=<nonce>` when a nonce is
 * given, `push-options`, `session-id=<sid>` when given, then `object-format=<hash>` and
 * `agent=` (always, a SHA-1 repository's too). Capabilities git does not know keep their order
 * before `object-format=`.
 *
 * @example
 * ```ts
 * receivePackV0Capabilities(["report-status", "ofs-delta", "atomic"], SHA1);
 * // ["report-status", "atomic", "ofs-delta", "object-format=sha1", "agent=statewalker-vcs/1.0"]
 * ```
 */
export function receivePackV0Capabilities(
  capabilities: readonly string[],
  format: ObjectFormat,
  extras: ReceivePackV0Extras = {},
): string[] {
  const name = (c: string) => c.split("=")[0] as string;
  const rank = (c: string) => {
    const at = RECEIVE_PACK_V0_ORDER.indexOf(name(c));
    return at < 0 ? RECEIVE_PACK_V0_ORDER.length : at;
  };
  const session =
    extras.sessionId !== undefined
      ? `session-id=${extras.sessionId}`
      : capabilities.find((c) => name(c) === "session-id");
  const list = capabilities
    .filter(
      (c) => !["push-cert", "session-id", OBJECT_FORMAT_CAPABILITY, "agent"].includes(name(c)),
    )
    .concat(extras.pushCertNonce !== undefined ? [`push-cert=${extras.pushCertNonce}`] : [])
    .concat(session !== undefined ? [session] : [])
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map(({ c }) => c);
  const named = capabilities.find((c) => name(c) === OBJECT_FORMAT_CAPABILITY);
  const agent = capabilities.find((c) => name(c) === "agent");
  list.push(
    named ?? `${OBJECT_FORMAT_CAPABILITY}=${format.name}`,
    agent ?? `agent=${SERVER_AGENT}`,
  );
  return list;
}
