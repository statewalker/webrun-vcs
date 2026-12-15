import type { WorkingCopy } from "@statewalker/vcs-working-tree";

interface GitConfigLike {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  unsetSection(section: string): void;
  subsections(section: string): string[];
  save?(): Promise<void>;
}

function isGitConfigLike(config: unknown): config is GitConfigLike {
  if (typeof config !== "object" || config === null) return false;
  const c = config as Record<string, unknown>;
  return ["get", "set", "unsetSection", "subsections"].every((m) => typeof c[m] === "function");
}

/**
 * The few configuration reads and writes the metadata commands make, over a working copy's
 * configuration: a git configuration (`.git/config`, saved after each write) or the plain
 * key bag in-memory working copies use, as vcs-commands' remote configuration reads both.
 */
export class MetaConfig {
  constructor(private readonly workingCopy: WorkingCopy) {}

  private get bag(): Record<string, unknown> {
    return (this.workingCopy.config ?? {}) as Record<string, unknown>;
  }

  /** The last value of a key, as text (`true` for a variable without a value). */
  get(key: string): string | undefined {
    const config = this.workingCopy.config;
    let value: unknown;
    if (isGitConfigLike(config)) value = config.get(key);
    else {
      value = this.bag[key];
      if (Array.isArray(value)) value = value[value.length - 1];
    }
    if (value === undefined || value === null) return undefined;
    return String(value);
  }

  bool(key: string): boolean {
    const value = this.get(key)?.toLowerCase();
    return value === "true" || value === "yes" || value === "on" || value === "1";
  }

  subsections(section: string): string[] {
    const config = this.workingCopy.config;
    if (isGitConfigLike(config)) return config.subsections(section);
    const found: string[] = [];
    for (const key of Object.keys(this.bag)) {
      const parts = key.split(".");
      if (parts.length < 3 || parts[0].toLowerCase() !== section) continue;
      const sub = parts.slice(1, -1).join(".");
      if (!found.includes(sub)) found.push(sub);
    }
    return found;
  }

  async set(entries: Array<[string, string]>): Promise<void> {
    const config = this.workingCopy.config;
    if (isGitConfigLike(config)) {
      for (const [k, v] of entries) config.set(k, v);
      await config.save?.();
    } else {
      for (const [k, v] of entries) this.bag[k] = v;
    }
  }

  async removeSection(section: string): Promise<void> {
    const config = this.workingCopy.config;
    if (isGitConfigLike(config)) {
      config.unsetSection(section);
      await config.save?.();
      return;
    }
    const [name, ...rest] = section.split(".");
    const sub = rest.join(".");
    for (const key of Object.keys(this.bag)) {
      const parts = key.split(".");
      if (parts[0].toLowerCase() === name && parts.slice(1, -1).join(".") === sub) {
        delete this.bag[key];
      }
    }
  }
}
