/**
 * Support for the native twins of JGit's ref-store tests (`RefDirectoryTest`,
 * `BatchRefUpdateTest`): a repository built by native git, copied into a twin for native
 * git and one for ours, and the comparisons the twins share (refs as `for-each-ref` lists
 * them, packed-refs bytes, the `refs/` tree, reflogs, the reference-transaction hook's
 * stdin per phase). Native git decides every expected value; JGit only gives the inputs.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type GitObjects,
  objectFormatOf,
  type Refs,
  type RefTransactionHook,
} from "@statewalker/vcs-core";
import { createGitFilesBackend } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import { type HookSession, refTransactionHookOf } from "../src/index.js";
import { nativeGitEnv } from "./native-git-http-backend.js";
import { git3Binary, nativeGit3Env } from "./native-git3.js";

export type RefFormat = "files" | "reftable";

/** A native git to twin with: its binary, environment and the version ours follows. */
export interface NativeGit {
  label: string;
  bin: string;
  /** `major.minor` of `git --version` */
  version: [number, number];
  /** The hooks' compatibility ours follows for this git */
  compatibility: "2.43" | "2.56";
  env(home: string): Record<string, string>;
}

function versionOf(bin: string): [number, number] {
  const out = execFileSync(bin, ["--version"], { encoding: "utf8" });
  const m = /(\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

function nativeGit(label: string, bin: string, env: (home: string) => Record<string, string>) {
  const version = versionOf(bin);
  // git 2.46 added the `preparing` state; ours tells 2.5x's transactions
  const compatibility: "2.43" | "2.56" =
    version[0] > 2 || (version[0] === 2 && version[1] >= 46) ? "2.56" : "2.43";
  return { label, bin, version, compatibility, env };
}

/** The git on PATH (2.43 in the sandbox, 2.5x on CI). */
export const PATH_GIT: NativeGit = nativeGit("git", "git", nativeGitEnv);

/** git master built with WITH_BREAKING_CHANGES (`$GIT3`), if set. */
export function git3(): NativeGit | undefined {
  const bin = git3Binary();
  return bin ? nativeGit("$GIT3", bin, nativeGit3Env) : undefined;
}

/** Whether `git` can create `format` repositories (reftable: 2.45+). */
export function supportsFormat(git: NativeGit, format: RefFormat): boolean {
  if (format === "files") return true;
  return git.version[0] > 2 || (git.version[0] === 2 && git.version[1] >= 45);
}

/** The identity and date both twins write reflog lines with (the env's committer). */
export const IDENT = "Interop Tester <interop@example.com> 1112911993 +0000";

/** One repository built by native git and its two twins. */
export class RefTwins {
  readonly base: string;
  readonly theirs: string;
  readonly ours: string;
  private readonly env: Record<string, string>;
  private cachedRefs: Refs | undefined;
  private cachedObjects: GitObjects | undefined;
  /** What our store's reference-transaction hook heard, as git's hook script logs it */
  readonly ourHookLog: string[] = [];

  constructor(
    readonly root: string,
    readonly git: NativeGit,
    readonly format: RefFormat,
    options: {
      bare?: boolean;
      config?: Record<string, string>;
      /** The base's hash (`init --object-format`), else the native git's default */
      objectFormat?: "sha1" | "sha256";
    } = {},
  ) {
    this.env = { ...git.env(root), GIT_EDITOR: "true" };
    this.base = join(root, "base");
    this.theirs = join(root, "theirs");
    this.ours = join(root, "ours");
    const init = ["init", "-q", "-b", "master"];
    if (options.objectFormat) init.push(`--object-format=${options.objectFormat}`);
    if (format === "reftable") init.push("--ref-format=reftable");
    else if (supportsFormat(git, "reftable")) init.push("--ref-format=files");
    this.g(root, [...init, "base"]);
    const config = {
      "core.logAllRefUpdates": "true",
      // no 1 s retries for the lock cases, in native git or ours
      "core.filesRefLockTimeout": "0",
      "core.packedRefsTimeout": "0",
      ...options.config,
    };
    for (const [key, value] of Object.entries(config)) this.g(this.base, ["config", key, value]);
  }

  /** Native git in `cwd`; its stdout (throws when git fails). */
  g(cwd: string, args: string[], input?: string): string {
    const r = this.run(cwd, args, input);
    if (r.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`);
    }
    return r.stdout;
  }

  run(cwd: string, args: string[], input?: string) {
    return this.runWithEnv(cwd, args, input, {});
  }

  runWithEnv(cwd: string, args: string[], input: string | undefined, env: Record<string, string>) {
    return spawnSync(this.git.bin, args, {
      cwd,
      env: { ...this.env, ...env },
      encoding: "utf8",
      ...(input !== undefined ? { input } : {}),
    });
  }

  /** The base repository's git directory. */
  get baseGitDir(): string {
    return join(this.base, ".git");
  }

  /** Two commits (B a child of A) and two annotated tags (v1_0 of A, v2_0 of B). */
  objects(): { A: string; B: string; v1_0: string; v2_0: string } {
    const tree = this.g(this.base, ["mktree"], "").trim();
    const A = this.g(this.base, ["commit-tree", tree, "-m", "A"]).trim();
    const B = this.g(this.base, ["commit-tree", tree, "-p", A, "-m", "B"]).trim();
    const tag = (name: string, id: string) =>
      this.g(
        this.base,
        ["mktag"],
        `object ${id}\ntype commit\ntag ${name}\ntagger ${IDENT}\n\n${name}\n`,
      ).trim();
    return { A, B, v1_0: tag("v1_0", A), v2_0: tag("v2_0", B) };
  }

  /** Write a file below the base's git directory (a loose ref, packed-refs, garbage). */
  writeGitFile(name: string, content: string): void {
    const path = join(this.baseGitDir, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }

  /**
   * Copy the base into the two twins, with a reference-transaction hook logging into the
   * native twin's `hook.log` (ours hears its store's hook, {@link ourHookLog}).
   */
  split(): void {
    cpSync(this.base, this.theirs, { recursive: true, preserveTimestamps: true });
    cpSync(this.base, this.ours, { recursive: true, preserveTimestamps: true });
    const hook = join(this.theirs, ".git", "hooks", "reference-transaction");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nprintf "== %s\\n" "$1" >>"$HOOK_LOG"\ncat >>"$HOOK_LOG"\n');
    chmodSync(hook, 0o755);
    this.env.HOOK_LOG = join(this.root, "hook.log");
    writeFileSync(this.env.HOOK_LOG, "");
  }

  /** Forget what both hooks heard so far (setup steps run after the split). */
  resetHookLogs(): void {
    writeFileSync(this.env.HOOK_LOG as string, "");
    this.ourHookLog.length = 0;
  }

  /** What the native twin's hook heard, one entry per call (`== <state>\n<stdin>`). */
  theirHookLog(): string[] {
    const text = readFileSync(this.env.HOOK_LOG as string, "utf8");
    return text
      .split(/^(?===)/m)
      .filter(Boolean)
      .map((entry) => entry);
  }

  /** Our store over the ours twin, its hook recording into {@link ourHookLog}. */
  async oursRefs(): Promise<Refs> {
    if (this.cachedRefs) return this.cachedRefs;
    const files = createNodeFilesApi({ rootDir: this.ours });
    const history = (await createGitFilesBackend({ files })).history;
    this.cachedObjects = history.objects;
    const refs = history.refs;
    const log = this.ourHookLog;
    const session = {
      compatibility: this.git.compatibility,
      enabled: true,
      async run(_name: string, options: { args?: string[]; stdin?: string }) {
        log.push(`== ${options.args?.[0]}\n${options.stdin ?? ""}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as HookSession;
    const hook: RefTransactionHook = refTransactionHookOf(session, {
      objectFormat: objectFormatOf(history),
    });
    (refs as Refs & { setTransactionHook?(h: RefTransactionHook): void }).setTransactionHook?.(
      hook,
    );
    this.cachedRefs = refs;
    return refs;
  }

  /** The objects of our twin (what commands verify ref targets against). */
  async oursObjects(): Promise<GitObjects> {
    await this.oursRefs();
    return this.cachedObjects as GitObjects;
  }

  /** The refs of a twin as native git lists them. */
  listing(dir: string): string {
    const refs = this.g(dir, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"]);
    const head = this.run(dir, ["symbolic-ref", "-q", "HEAD"]).stdout;
    const headId = this.run(dir, ["rev-parse", "-q", "--verify", "HEAD"]).stdout;
    return `${refs}HEAD -> ${head.trim()} ${headId.trim()}\n`;
  }

  /** packed-refs of a twin (undefined when absent). */
  packedRefs(dir: string): string | undefined {
    const path = join(dir, ".git", "packed-refs");
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  /** The `refs/` tree of a files twin: every directory and file, with loose refs' content. */
  refsTree(dir: string): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
      const path = join(dir, ".git", rel);
      for (const name of readdirSync(path).sort()) {
        const child = `${rel}/${name}`;
        if (statSync(join(path, name)).isDirectory()) {
          out.push(`${child}/`);
          walk(child);
        } else out.push(`${child} ${readFileSync(join(path, name), "utf8").trim()}`);
      }
    };
    walk("refs");
    return out;
  }

  /**
   * Every reflog of a twin, file by file: a files twin's `logs/` as written, a reftable
   * twin's through `git refs migrate --ref-format=files` of a copy (git's own reflog listing
   * hides deleted refs' logs and lines of tag objects).
   */
  reflogs(dir: string): Record<string, string> {
    let gitDir = join(dir, ".git");
    if (this.format === "reftable") {
      const copy = `${dir}-migrated`;
      cpSync(dir, copy, { recursive: true });
      this.g(copy, ["refs", "migrate", "--ref-format=files"]);
      gitDir = join(copy, ".git");
    }
    const out: Record<string, string> = {};
    const walk = (rel: string) => {
      const path = join(gitDir, rel);
      if (!existsSync(path)) return;
      for (const name of readdirSync(path).sort()) {
        const child = rel ? `${rel}/${name}` : name;
        if (statSync(join(path, name)).isDirectory()) walk(child);
        else out[child] = readFileSync(join(path, name), "utf8");
      }
    };
    walk("logs");
    return out;
  }

  /** `git refs verify` / fsck of a twin is clean (where the version has `git refs`). */
  verify(dir: string): void {
    const fsck = this.run(dir, ["fsck", "--no-progress", "--no-dangling"]);
    if (fsck.status !== 0) throw new Error(`fsck failed: ${fsck.stdout}${fsck.stderr}`);
  }
}

/**
 * What a refusal of native `git update-ref` is about, from its `fatal:` line, in the words of
 * ours' `RefRejectReason` (`missing-object` and `non-commit` are `verifyRefTargets`' reasons,
 * which commands check before a batch: our stores do not check
 * that a written object exists).
 */
export function refusalOf(stderr: string): { name: string; reason: string } | undefined {
  const line = stderr.split("\n").find((l) => l.startsWith("fatal: ") || l.startsWith("error: "));
  if (!line) return undefined;
  // update-ref --stdin's parse errors name the ref unquoted: `fatal: update <ref>: invalid
  // <old-oid>: <value>` (2.43: `<oldvalue>`, `<newvalue>`)
  const malformed = /^fatal: \w+ (\S+): invalid <(?:old|new)(?:-oid|value)>/.exec(line);
  if (malformed) return { name: malformed[1] as string, reason: "invalid-object-id" };
  const named = /'([^']+)'/.exec(line)?.[1] ?? "";
  if (/with nonexistent object/.test(line)) return { name: named, reason: "missing-object" };
  if (/trying to write non-commit object/.test(line)) return { name: named, reason: "non-commit" };
  if (/cannot process '([^']+)' and '([^']+)' at the same time/.test(line)) {
    return { name: named, reason: "df-conflict" };
  }
  const exists = /'([^']+)' exists; cannot create '([^']+)'/.exec(line);
  if (exists) return { name: exists[2] as string, reason: "df-conflict" };
  if (/Unable to create '.*\.lock'|unable to lock|File exists/.test(line)) {
    return { name: named, reason: "locked" };
  }
  if (/is at .* but expected|unable to resolve reference|reference already exists/.test(line)) {
    return { name: named, reason: "mismatch" };
  }
  return { name: named, reason: line };
}
