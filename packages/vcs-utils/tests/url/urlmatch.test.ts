import { describe, expect, it } from "vitest";
import {
  isUrlNormalizeError,
  type NormalizedUrl,
  normalizeUrl,
  selectUrlMatches,
  urlMatchedEntries,
} from "../../src/url/index.js";

const norm = (url: string, allowGlobs = false): NormalizedUrl => {
  const n = normalizeUrl(url, { allowGlobs });
  if (isUrlNormalizeError(n)) throw new Error(n.error);
  return n;
};

describe("normalizeUrl (urlmatch.c url_normalize)", () => {
  it("lowers scheme and host, drops default ports, resolves dot segments, fixes escapes", () => {
    expect(norm("HTTPS://User@Example.COM:443/a/./b/../c").url).toBe(
      "https://User@example.com/a/c",
    );
    expect(norm("http://x:0080").url).toBe("http://x/");
    expect(norm("http://x:8080/%7e%2F%41 b").url).toBe("http://x:8080/~%2FA%20b");
    expect(norm("file:///tmp/x").url).toBe("file:///tmp/x");
  });

  it("refuses what git refuses, with git's reasons", () => {
    const error = (url: string) => {
      const n = normalizeUrl(url);
      return isUrlNormalizeError(n) ? n.error : undefined;
    };
    expect(error("example.com")).toBe("invalid URL scheme name or missing '://' suffix");
    expect(error("https://")).toBe("missing host and scheme is not 'file:'");
    expect(error("https://a b/")).toBe("invalid characters in host name");
    expect(error("https://x:70000/")).toBe("invalid port number");
    expect(error("https://x/%zz")).toBe("invalid %XX escape sequence");
    expect(error("https://x/..")).toBe("invalid '..' path segment");
    expect(error("file://:22/x")).toBe("a 'file:' URL may not have a port number");
    expect(error("https://*.x")).toBe("invalid characters in host name");
    expect(isUrlNormalizeError(normalizeUrl("https://*.x", { allowGlobs: true }))).toBe(false);
  });
});

describe("normalizeUrl path segments", () => {
  it("resolves . and .. as url_normalize does, trailing and empty segments kept", () => {
    expect(norm("http://h/a/.").url).toBe("http://h/a");
    expect(norm("http://h/a/./").url).toBe("http://h/a/");
    expect(norm("http://h/./b").url).toBe("http://h/b");
    expect(norm("http://h/a/b/../").url).toBe("http://h/a/");
    expect(norm("http://h/a//..").url).toBe("http://h/a");
    expect(norm("http://h//..").url).toBe("http://h/");
    expect(norm("http://h/a/%2e%2E/b?x=/../#f").url).toBe("http://h/b?x=/../#f");
    expect(isUrlNormalizeError(normalizeUrl("http://h/a/../.."))).toBe(true);
  });

  it("is linear in the number of segments", () => {
    const url = `http://h/${"a/".repeat(100000)}${"../".repeat(50000)}`;
    const started = performance.now();
    const n = norm(url);
    const elapsed = performance.now() - started;
    expect(n.url.length).toBe("http://h/".length + 50000 * 2);
    // quadratic string rebuilding took tens of seconds at this size
    expect(elapsed).toBeLessThan(2000);
  });
});

describe("selectUrlMatches (urlmatch_config_entry)", () => {
  const entries = [
    { key: "http.sslverify", value: "plain" },
    { key: "http.https://example.com/.cookiefile", value: "root" },
    { key: "http.https://example.com/sub.cookiefile", value: "sub" },
    { key: "http.https://user@example.com/.cookiefile", value: "user" },
    { key: "http.https://*.example.com.cookiefile", value: "wildcard" },
    { key: "http.https://example.com.sslverify", value: "host" },
  ];
  const pick = (url: string, key?: string) =>
    Object.fromEntries(
      [...selectUrlMatches(entries, "http", norm(url), key)].map(([k, e]) => [k, e.value]),
    );

  it("prefers the longest host, then the longest path, then a user", () => {
    expect(pick("https://example.com/sub/x")).toEqual({
      "http.cookiefile": "sub",
      "http.sslverify": "host",
    });
    expect(pick("https://user@example.com/")).toEqual({
      "http.cookiefile": "user",
      "http.sslverify": "host",
    });
    expect(pick("https://a.example.com/", "cookiefile")).toEqual({ "http.cookiefile": "wildcard" });
    expect(pick("https://other.org/")).toEqual({ "http.sslverify": "plain" });
  });
});

describe("urlMatchedEntries options (credential.c's select_all, match_partial_url)", () => {
  const entries = [
    { key: "credential.https://example.com/repo.git.helper", value: "longer" },
    { key: "credential.https://example.com.helper", value: "shorter" },
    { key: "credential.example.com.helper", value: "partial" },
  ];
  const url = norm("https://example.com/repo.git");

  it("by default drops a match worse than one already seen", () => {
    const values = [...urlMatchedEntries(entries, "credential", url)].map((m) => m.entry.value);
    expect(values).toEqual(["longer"]);
  });

  it("with selectAll passes on every match, and asks fallbackMatch for what does not normalize", () => {
    const asked: string[] = [];
    const values = [
      ...urlMatchedEntries(entries, "credential", url, undefined, {
        selectAll: true,
        fallbackMatch: (configUrl) => {
          asked.push(configUrl);
          return true;
        },
      }),
    ].map((m) => m.entry.value);
    expect(values).toEqual(["longer", "shorter", "partial"]);
    expect(asked).toEqual(["example.com"]);
  });
});
