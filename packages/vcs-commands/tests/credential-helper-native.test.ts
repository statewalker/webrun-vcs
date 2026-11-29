/**
 * git's credential helper protocol (credential.c, statewalker/webrun-vcs#564), ported from
 * t0300-credentials.sh: native `git credential fill|approve|reject` and ours drive the same
 * helper scripts (t0300's `dump`, `verbatim`, `useless`, `quit`, ...) through the same
 * configuration (`GIT_CONFIG_COUNT` for t0300's `-c credential.helper=...`, the repository's
 * file for its `test_config`). Ours runs `cmd_credential`'s steps over the exported engine
 * (`readCredential`, `CredentialHelpers`, `writeCredential`), its helpers through the host's
 * hook runner; native git decides stdout, stderr (the helpers' dumps, git's warnings and
 * deaths) and the exit status. The prompts git falls back on are a death here
 * (`GIT_TERMINAL_PROMPT=0`, no askpass), as in ours.
 */

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeGitHostEnvironment,
  createNodeHookRunner,
} from "@statewalker/vcs-utils-node/files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CredentialCompatibility,
  CredentialError,
  credentialHelpersOf,
  describeCredential,
  newCredential,
  nextState,
  readCredential,
  setAllCapabilities,
  writeCredential,
} from "../src/index.js";
import { openOurs } from "./merge-native-helpers.js";
import { gitRun, testEnv } from "./status-native-support.js";

const nativeVersion = (() => {
  const out = gitRun(tmpdir(), tmpdir(), ["--version"]).stdout;
  const m = /git version (\d+)\.(\d+)/.exec(out);
  return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
})();
const describeGit = nativeVersion > 0 && process.platform === "linux" ? describe : describe.skip;
/** capabilities, authtype, state[] and protectProtocol came with 2.46 */
const compatibility: CredentialCompatibility = nativeVersion >= 246 ? "2.56" : "2.43";
const modern = compatibility === "2.56";

let root: string;
let bin: string;
let counter = 0;

/** t0300's "setup helper scripts", as written there */
const DUMP = `whoami=$(echo $0 | sed s/.*git-credential-//)
echo >&2 "$whoami: $*"
OIFS=$IFS
IFS==
while read key value; do
	echo >&2 "$whoami: $key=$value"
	if test -z "\${key%%*\\[\\]}"
	then
		key=\${key%%\\[\\]}
		eval "$key=\\"\\$$key $value\\""
	else
		eval "$key=$value"
	fi
done
IFS=$OIFS
`;

const SCRIPTS: Record<string, string> = {
  useless: ". ./dump\nexit 0\n",
  quit: ". ./dump\necho quit=1\n",
  verbatim:
    'user=$1; shift\npass=$1; shift\n. ./dump\ntest -z "$user" || echo username=$user\ntest -z "$pass" || echo password=$pass\n',
  "verbatim-cred": `authtype=$1; shift\ncredential=$1; shift\n. ./dump\necho capability[]=authtype\necho capability[]=state\ntest -z "\${capability##*authtype*}" || exit 0\ntest -z "$authtype" || echo authtype=$authtype\ntest -z "$credential" || echo credential=$credential\ntest -z "\${capability##*state*}" || exit 0\necho state[]=verbatim-cred:foo\n`,
  "verbatim-ephemeral": `authtype=$1; shift\ncredential=$1; shift\n. ./dump\necho capability[]=authtype\ntest -z "\${capability##*authtype*}" || exit 0\ntest -z "$authtype" || echo authtype=$authtype\ntest -z "$credential" || echo credential=$credential\necho "ephemeral=1"\n`,
  "verbatim-with-expiry":
    'user=$1; shift\npass=$1; shift\npexpiry=$1; shift\n. ./dump\ntest -z "$user" || echo username=$user\ntest -z "$pass" || echo password=$pass\ntest -z "$pexpiry" || echo password_expiry_utc=$pexpiry\n',
  yep: "echo password=yep\n",
  garbage: ". ./dump\necho username=half\necho not a credential line\necho password=never\n",
};

/** t0300's `$HELPER` */
const HELPER = "!f() {\n\t\tcat >/dev/null\n\t\techo username=foo\n\t\techo password=bar\n\t}; f";

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

interface Case {
  /** `t0300-credentials.sh: "<title>"` */
  title: string;
  op: "fill" | "approve" | "reject";
  /** t0300's `check` helpers (`-c credential.helper=<h>`, after the repository's config) */
  helpers?: string[];
  /** The repository's configuration (`test_config`), in order */
  config?: [string, string][];
  input: string;
  /** Needs git 2.46+ (capabilities, authtype, protectProtocol) */
  modern?: boolean;
}

/** A case directory: a repository with t0300's `dump` beside the helpers' working directory. */
function caseDir(config: [string, string][] = []): string {
  const dir = join(root, `case-${counter++}`);
  mkdirSync(dir);
  gitRun(root, dir, ["init", "-q"]);
  writeFileSync(join(dir, "dump"), DUMP);
  for (const [key, value] of config) gitRun(root, dir, ["config", "--add", key, value]);
  return dir;
}

/** The test environment with t0300's `-c credential.helper=` options as GIT_CONFIG_COUNT. */
function envFor(helpers: string[] = []): Record<string, string> {
  const env = testEnv(root, { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` });
  let count = Number(env.GIT_CONFIG_COUNT ?? "0");
  for (const helper of helpers) {
    env[`GIT_CONFIG_KEY_${count}`] = "credential.helper";
    env[`GIT_CONFIG_VALUE_${count}`] = helper;
    count++;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

function native(dir: string, op: string, input: string, env: Record<string, string>): Run {
  const r = gitRun(root, dir, ["credential", op], { ...env, __STDIN__: "" });
  void r;
  // gitRun has no stdin: spawn here with it
  const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
  const run = spawnSync("git", ["credential", op], { cwd: dir, env, input });
  return {
    status: run.status ?? -1,
    stdout: run.stdout.toString("utf8"),
    stderr: run.stderr.toString("utf8"),
  };
}

/** builtin/credential.c's cmd_credential over our engine. */
async function ours(dir: string, op: Case["op"], input: string, env: Record<string, string>) {
  const hookRunner = createNodeHookRunner({ env, compatibility });
  const git = await openOurs(
    root,
    createNodeGitHostEnvironment({ env, hookRunner }),
    undefined,
    dir.slice(root.length + 1),
  );
  let stderr = "";
  const helpers = credentialHelpersOf(git.workingCopy, {
    onStderr: (text) => {
      stderr += text;
    },
  });
  const warn = (line: string) => {
    stderr += line;
  };
  const c = newCredential();
  try {
    if (!readCredential(c, input, "initial", compatibility, warn)) {
      throw new CredentialError("unable to read credential from stdin");
    }
    let stdout = "";
    if (op === "fill") {
      if (!(await helpers.fill(c, false))) {
        // credential_getpass: git_prompt without askpass under GIT_TERMINAL_PROMPT=0
        const what = c.username === undefined ? "Username" : "Password";
        const desc = describeCredential(c, compatibility);
        const prompt = desc ? `${what} for '${desc}': ` : `${what}: `;
        throw new CredentialError(`could not read ${prompt}terminal prompts disabled`);
      }
      if (modern) nextState(c);
      stdout = writeCredential(c, "response", compatibility);
    } else {
      if (modern) setAllCapabilities(c, "helper");
      if (op === "approve") await helpers.approve(c);
      else await helpers.reject(c);
    }
    return { status: 0, stdout, stderr };
  } catch (error) {
    if (!(error instanceof CredentialError)) throw error;
    return { status: 128, stdout: "", stderr: `${stderr}${error.message}\n` };
  }
}

async function twins(c: Pick<Case, "op" | "helpers" | "config" | "input">) {
  const dir = caseDir(c.config);
  const env = envFor(c.helpers);
  const expected = native(dir, c.op, c.input, env);
  const actual = await ours(dir, c.op, c.input, env);
  return { expected, actual };
}

const lines = (...l: string[]) => `${l.join("\n")}\n`;
const HTTP = lines("protocol=http", "host=example.com");

const CASES: Case[] = [
  {
    title: 't0300-credentials.sh: "credential_fill invokes helper"',
    op: "fill",
    helpers: ["verbatim foo bar"],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "credential_fill invokes helper with credential"',
    op: "fill",
    helpers: ["verbatim-cred Bearer token"],
    input: lines("capability[]=authtype", "protocol=http", "host=example.com"),
    modern: true,
  },
  {
    title: 't0300-credentials.sh: "credential_fill invokes helper with ephemeral credential"',
    op: "fill",
    helpers: ["verbatim-ephemeral Bearer token"],
    input: lines("capability[]=authtype", "protocol=http", "host=example.com"),
    modern: true,
  },
  {
    title: 't0300-credentials.sh: "credential_fill invokes helper with credential and state"',
    op: "fill",
    helpers: ["verbatim-cred Bearer token"],
    input: lines(
      "capability[]=authtype",
      "capability[]=state",
      "protocol=http",
      "host=example.com",
    ),
    modern: true,
  },
  {
    title: 't0300-credentials.sh: "credential_fill invokes multiple helpers"',
    op: "fill",
    helpers: ["useless", "verbatim foo bar"],
    input: HTTP,
  },
  {
    title:
      't0300-credentials.sh: "credential_fill response does not get capabilities when helpers are incapable"',
    op: "fill",
    helpers: ["useless", "verbatim foo bar"],
    input: lines(
      "capability[]=authtype",
      "capability[]=state",
      "protocol=http",
      "host=example.com",
    ),
    modern: true,
  },
  {
    title:
      't0300-credentials.sh: "credential_fill response does not get capabilities when caller is incapable"',
    op: "fill",
    helpers: ["verbatim-cred Bearer token", "verbatim foo bar"],
    input: HTTP,
    modern: true,
  },
  {
    title: 't0300-credentials.sh: "credential_fill stops when we get a full response"',
    op: "fill",
    helpers: ["verbatim one two", "verbatim three four"],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "credential_fill thinks a credential is a full response"',
    op: "fill",
    helpers: ["verbatim-cred Bearer token", "verbatim three four"],
    input: lines("capability[]=authtype", "protocol=http", "host=example.com"),
    modern: true,
  },
  {
    title: 't0300-credentials.sh: "credential_fill continues through partial response"',
    op: "fill",
    helpers: ['verbatim one ""', "verbatim two three"],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "credential_fill populates password_expiry_utc"',
    op: "fill",
    helpers: ["verbatim-with-expiry one two 9999999999"],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "credential_fill ignores expired password"',
    op: "fill",
    helpers: ["verbatim-with-expiry one two 5", "verbatim three four"],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "credential_fill passes along metadata"',
    op: "fill",
    helpers: ["verbatim one two"],
    input: lines("protocol=ftp", "host=example.com", "path=foo.git"),
  },
  {
    title: 't0300-credentials.sh: "credential_approve calls all helpers"',
    op: "approve",
    helpers: ["useless", "verbatim one two"],
    input: lines("protocol=http", "host=example.com", "username=foo", "password=bar"),
  },
  {
    title: 't0300-credentials.sh: "credential_approve stores password expiry"',
    op: "approve",
    helpers: ["useless"],
    input: lines(
      "protocol=http",
      "host=example.com",
      "username=foo",
      "password=bar",
      "password_expiry_utc=9999999999",
    ),
  },
  {
    title: 't0300-credentials.sh: "credential_approve stores oauth refresh token"',
    op: "approve",
    helpers: ["useless"],
    input: lines(
      "protocol=http",
      "host=example.com",
      "username=foo",
      "password=bar",
      "oauth_refresh_token=xyzzy",
    ),
  },
  {
    title: 't0300-credentials.sh: "do not bother storing password-less credential"',
    op: "approve",
    helpers: ["useless"],
    input: lines("protocol=http", "host=example.com", "username=foo"),
  },
  {
    title: 't0300-credentials.sh: "credential_approve does not store expired password"',
    op: "approve",
    helpers: ["useless"],
    input: lines(
      "protocol=http",
      "host=example.com",
      "username=foo",
      "password=bar",
      "password_expiry_utc=5",
    ),
  },
  {
    title: 't0300-credentials.sh: "credential_reject calls all helpers"',
    op: "reject",
    helpers: ["useless", "verbatim one two"],
    input: lines("protocol=http", "host=example.com", "username=foo", "password=bar"),
  },
  {
    title: 't0300-credentials.sh: "credential_reject erases credential regardless of expiry"',
    op: "reject",
    helpers: ["useless"],
    input: lines(
      "protocol=http",
      "host=example.com",
      "username=foo",
      "password=bar",
      "password_expiry_utc=5",
    ),
  },
  {
    title: 't0300-credentials.sh: "usernames can be preserved"',
    op: "fill",
    helpers: ['verbatim "" three'],
    input: lines("protocol=http", "host=example.com", "username=one"),
  },
  {
    title: 't0300-credentials.sh: "usernames can be overridden"',
    op: "fill",
    helpers: ["verbatim two three"],
    input: lines("protocol=http", "host=example.com", "username=one"),
  },
  {
    title: 't0300-credentials.sh: "do not bother completing already-full credential"',
    op: "fill",
    helpers: ["verbatim three four"],
    input: lines("protocol=http", "host=example.com", "username=one", "password=two"),
  },
  {
    title: 't0300-credentials.sh: "respect configured credentials"',
    op: "fill",
    config: [["credential.helper", HELPER]],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "match configured credential"',
    op: "fill",
    config: [["credential.https://example.com.helper", HELPER]],
    input: lines("protocol=https", "host=example.com", "path=repo.git"),
  },
  {
    title: 't0300-credentials.sh: "do not match configured credential"',
    op: "fill",
    config: [["credential.https://foo.helper", HELPER]],
    input: lines("protocol=https", "host=bar"),
  },
  {
    title: 't0300-credentials.sh: "match multiple configured helpers"',
    op: "fill",
    config: [
      ["credential.helper", 'verbatim "" ""'],
      ["credential.https://example.com.helper", HELPER],
    ],
    input: lines("protocol=https", "host=example.com", "path=repo.git"),
  },
  {
    title: 't0300-credentials.sh: "match multiple configured helpers with URLs"',
    op: "fill",
    config: [
      ["credential.https://example.com/repo.git.helper", 'verbatim "" ""'],
      ["credential.https://example.com.helper", HELPER],
    ],
    input: lines("protocol=https", "host=example.com", "path=repo.git"),
  },
  {
    title: 't0300-credentials.sh: "match percent-encoded values"',
    op: "fill",
    config: [["credential.https://example.com/%2566.git.helper", HELPER]],
    input: lines("url=https://example.com/%2566.git"),
  },
  {
    title: 't0300-credentials.sh: "match percent-encoded UTF-8 values in path"',
    op: "fill",
    config: [
      ["credential.https://example.com.useHttpPath", "true"],
      ["credential.https://example.com/perú.git.helper", HELPER],
    ],
    input: lines("url=https://example.com/per%C3%BA.git"),
  },
  {
    title: 't0300-credentials.sh: "match percent-encoded values in username"',
    op: "fill",
    config: [["credential.https://user%2fname@example.com/foo/bar.git.helper", HELPER]],
    input: lines("url=https://user%2fname@example.com/foo/bar.git"),
  },
  {
    title: 't0300-credentials.sh: "match percent-encoded values in hostname"',
    op: "fill",
    config: [["credential.https://a%20b%20c/.helper", HELPER]],
    input: lines("url=https://a b c/"),
  },
  {
    title: 't0300-credentials.sh: "fetch with multiple path components"',
    op: "fill",
    config: [["credential.https://example.com/foo/repo.git.helper", "verbatim foo bar"]],
    input: lines("url=https://example.com/foo/repo.git"),
  },
  {
    title: 't0300-credentials.sh: "pull username from config"',
    op: "fill",
    config: [["credential.https://example.com.username", "foo"]],
    input: lines("protocol=https", "host=example.com"),
  },
  {
    title: 't0300-credentials.sh: "honors username from URL over helper (URL)"',
    op: "fill",
    config: [
      ["credential.https://example.com.username", "bob"],
      ["credential.https://example.com.helper", 'verbatim "" bar'],
    ],
    input: lines("url=https://alice@example.com"),
  },
  {
    title: 't0300-credentials.sh: "honors username from URL over helper (components)"',
    op: "fill",
    config: [
      ["credential.https://example.com.username", "bob"],
      ["credential.https://example.com.helper", 'verbatim "" bar'],
    ],
    input: lines("protocol=https", "host=example.com", "username=alice"),
  },
  {
    title: 't0300-credentials.sh: "last matching username wins"',
    op: "fill",
    config: [
      ["credential.https://example.com/path.git.username", "bob"],
      ["credential.https://example.com.username", "alice"],
      ["credential.https://example.com.helper", 'verbatim "" bar'],
    ],
    input: lines("url=https://example.com/path.git"),
  },
  {
    title: 't0300-credentials.sh: "http paths can be part of context"',
    op: "fill",
    helpers: ["verbatim foo bar"],
    input: lines("protocol=https", "host=example.com", "path=foo.git"),
  },
  {
    title: 't0300-credentials.sh: "http paths can be part of context"',
    op: "fill",
    helpers: ["verbatim foo bar"],
    config: [["credential.https://example.com.useHttpPath", "true"]],
    input: lines("protocol=https", "host=example.com", "path=foo.git"),
  },
  {
    title: 't0300-credentials.sh: "context uses urlmatch"',
    op: "fill",
    helpers: ["verbatim foo bar"],
    config: [["credential.https://*.org.useHttpPath", "true"]],
    input: lines("protocol=https", "host=example.org", "path=foo.git"),
  },
  {
    title: 't0300-credentials.sh: "helpers can abort the process"',
    op: "fill",
    helpers: ["quit", "verbatim foo bar"],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "empty helper spec resets helper list"',
    op: "fill",
    helpers: ["", "verbatim cmdline cmdline"],
    config: [["credential.helper", "verbatim file file"]],
    input: HTTP,
  },
  {
    title: 't0300-credentials.sh: "url parser rejects embedded newlines"',
    op: "fill",
    input: lines("url=https://one.example.com?%0ahost=two.example.com/"),
  },
  {
    title: 't0300-credentials.sh: "url parser rejects embedded carriage returns"',
    op: "fill",
    config: [["credential.helper", "!true"]],
    input: lines("url=https://example%0d.com/"),
    modern: true,
  },
  {
    title: 't0300-credentials.sh: "host-less URLs are parsed as empty host"',
    op: "fill",
    helpers: ["verbatim foo bar"],
    input: lines("url=cert:///path/to/cert.pem"),
  },
  {
    title: 't0300-credentials.sh: "credential system refuses to work with missing host"',
    op: "fill",
    input: lines("protocol=http"),
  },
  {
    title: 't0300-credentials.sh: "credential system refuses to work with missing protocol"',
    op: "fill",
    input: lines("host=example.com"),
  },
  ...(
    [
      ["https://example.com?foo.git", "bare query marker"],
      ["https://example.com#foo.git", "bare fragment marker"],
      ["https://example.com%23%3f%2f/foo.git", "not confused by encoded markers"],
    ] as const
  ).map(
    ([url, what]): Case => ({
      title: `t0300-credentials.sh: "url parser ${what === "not confused by encoded markers" ? "" : "handles "}${what}"`,
      op: "fill",
      helpers: ["verbatim user pass"],
      config: [["credential.useHTTPPath", "true"]],
      input: lines(`url=${url}`),
    }),
  ),
];

describeGit("credential helpers, as native git's (t0300)", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "credential-helper-"));
    bin = join(root, "bin");
    mkdirSync(bin);
    for (const [name, body] of Object.entries(SCRIPTS)) {
      const path = join(bin, `git-credential-${name}`);
      writeFileSync(path, `#!/bin/sh\n${body}`);
      chmodSync(path, 0o755);
    }
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  for (const c of CASES) {
    const run = c.modern && !modern ? it.skip : it;
    run(`${c.title} (${c.op} ${c.helpers?.join(" | ") ?? ""})`, async () => {
      const { expected, actual } = await twins(c);
      expect(actual).toEqual(expected);
    });
  }

  // t0300-credentials.sh: "credential config with partial URLs"
  it('t0300-credentials.sh: "credential config with partial URLs"', async () => {
    const input = lines("url=https://user@example.com/org/repo.git");
    for (const partial of [
      "example.com",
      "example.com/org/repo.git",
      "user@example.com",
      "user@example.com/org/repo.git",
      "https://",
      "https://example.com",
      "https://example.com/",
      "https://example.com/org",
      "https://example.com/org/",
      "https://example.com/org/repo.git",
      "https://user@example.com",
      "https://user@example.com/",
      "https://user@example.com/org",
      "https://user@example.com/org/",
      "https://user@example.com/org/repo.git",
      "/org/repo.git",
      "dont.use.this",
      "example.com/o",
      "user@example.com/o",
      "http://",
      "https://example.com/o",
      "https://user@example.com/o",
      "/o",
      "/repo",
    ]) {
      const { expected, actual } = await twins({
        op: "fill",
        config: [[`credential.${partial}.helper`, "yep"]],
        input,
      });
      expect({ partial, ...actual }).toEqual({ partial, ...expected });
    }
    const { expected, actual } = await twins({
      op: "fill",
      config: [
        ["credential./repo.helper", "yep"],
        ["credential.with%0anewline.username", "uh-oh"],
      ],
      input,
    });
    expect(actual).toEqual(expected);
    expect(actual.stderr).toContain("skipping credential lookup for key");
  });

  it("a helper printing a line without '=' is read up to it, with git's warning", async () => {
    const { expected, actual } = await twins({
      op: "fill",
      helpers: ["garbage", "verbatim two three"],
      input: HTTP,
    });
    expect(expected.stderr).toContain("warning: invalid credential line: not a credential line");
    expect(actual).toEqual(expected);
  });

  it("a helper that cannot start is passed over, its shell's error on stderr", async () => {
    const { expected, actual } = await twins({
      op: "fill",
      helpers: ["!no-such-credential-program", "verbatim two three"],
      input: HTTP,
    });
    expect(actual.status).toBe(expected.status);
    expect(actual.stdout).toBe(expected.stdout);
    // the shell names itself in its error (`sh: 1: ...`) on both sides
    expect(actual.stderr).toBe(expected.stderr);
  });
});

describe("credential helpers without a hook runner", () => {
  it("run no helper: the fill finds nothing, approve and reject do nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "credential-no-runner-"));
    try {
      const marker = join(dir, "ran");
      gitRun(dir, dir, ["init", "-q", "repo"]);
      gitRun(dir, join(dir, "repo"), [
        "config",
        "credential.helper",
        `!f() { echo ran >>${marker}; echo username=u; echo password=p; }; f`,
      ]);
      const git = await openOurs(
        dir,
        createNodeGitHostEnvironment({ env: testEnv(dir) }),
        undefined,
        "repo",
      );
      const helpers = credentialHelpersOf(git.workingCopy);
      const c = newCredential();
      readCredential(c, HTTP, "initial");
      expect(await helpers.fill(c, true)).toBe(false);
      c.username = "u";
      c.password = "p";
      await helpers.approve(c);
      await helpers.reject(c);
      const { existsSync } = await import("node:fs");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("readCredential's url= (credential_from_url's credential_clear)", () => {
  it("drops a token, its authtype, a refresh token and an expiry read before it", () => {
    const c = newCredential();
    readCredential(
      c,
      lines(
        "authtype=Bearer",
        "credential=tok",
        "oauth_refresh_token=r",
        "password_expiry_utc=9999999999",
        "url=https://other.example/",
      ),
      "helper",
    );
    expect(c.credential).toBeUndefined();
    expect(c.authtype).toBeUndefined();
    expect(c.oauthRefreshToken).toBeUndefined();
    expect(c.passwordExpiryUtc).toBeUndefined();
    expect(c.host).toBe("other.example");
  });
});
