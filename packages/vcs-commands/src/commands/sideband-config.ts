/**
 * `sideband.allowControlCharacters` (git 2.5x) as a git client reads it for a remote's URL:
 * what its side-band relay (`SidebandRelay` of vcs-transport) keeps of the control characters
 * in the server's messages.
 */

import { isUrlNormalizeError, normalizeUrl, urlMatchedEntries } from "@statewalker/vcs-utils";
import type { RemoteConfigStore } from "../remote-config/index.js";

/**
 * `sideband.allowControlCharacters` as transport.c's `sideband_apply_url_config` reads it for
 * the remote's URL (`sideband.<url>.allowControlCharacters` by urlmatch, the plain key too):
 * the last value read wins, a key without a value is true.
 *
 * @example
 * ```ts
 * const allowed = sidebandAllowControlCharacters(RemoteConfigStore.from(workingCopy), url);
 * ```
 */
export function sidebandAllowControlCharacters(
  config: RemoteConfigStore,
  url: string,
): string | boolean | undefined {
  const entries = config.entriesWithPrefix("sideband.") ?? [];
  const normalized = normalizeUrl(url);
  const matched = isUrlNormalizeError(normalized)
    ? entries
        .filter((e) => e.key.indexOf(".", 9) < 0)
        .map((entry) => ({ name: entry.key.slice(9), entry }))
    : [...urlMatchedEntries(entries, "sideband", normalized)];
  let value: string | boolean | undefined;
  for (const { name, entry } of matched) {
    if (name === "allowcontrolcharacters") value = entry.value ?? true;
  }
  return value;
}
