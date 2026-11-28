/**
 * Paths git takes as written: a `:/` pathspec element of `git check-ignore` keeps its `.`
 * and `..` components (pathspec.c's `init_pathspec_item` never runs `prefix_path_gently` for
 * it), and git then opens `sub/../.gitignore` and lstats `sub/..` from the top of the
 * worktree, leaving the operating system to resolve them.
 *
 * @example
 * ```typescript
 * rawPathSteps("sub/../x", "/w/top").map((s) => s.inside);
 * // ["sub", "", "x"]
 * rawPathSteps("../top/x", "/w/top").map((s) => [s.inside, s.above]);
 * // [[undefined, true], ["", false], ["x", false]]
 * ```
 */

/** One component of a path taken as written, and where the operating system takes it. */
export interface RawPathStep {
  /** The component as written (`.`, `..`, or a name; `""` between two slashes) */
  name: string;
  /** The path as written up to and including this component */
  raw: string;
  /**
   * The path inside the worktree this component lands on (`""` for the top), assuming every
   * component before it opens as a directory; undefined when it lands outside the worktree
   */
  inside?: string;
  /**
   * Whether it lands on a directory above the top on the way to the root (`..` from the top):
   * a directory whatever the worktree holds, never read
   */
  above: boolean;
}

/**
 * The components of `raw`, a path relative to the top of the worktree taken as written, each
 * with the place the operating system resolves it to. `hostTop` is the top's physical host
 * path (`realPath`): with it, a path climbing above the top and naming it again
 * (`a/../../top/x`) comes back inside, as the operating system resolves it; without it,
 * anything above the top stays outside. Callers check that each name on the way opens as a
 * directory (inside the worktree, without following a link) before they trust a later step,
 * and never read anything for a step without {@link RawPathStep.inside}.
 */
export function rawPathSteps(raw: string, hostTop?: string): RawPathStep[] {
  // the top's components; without a host path, tokens no name can equal ("/" is in none)
  const top = hostTop?.split("/").filter((p) => p.length > 0) ?? new Array(4096).fill("/");
  const at = [...top];
  const steps: RawPathStep[] = [];
  const names = raw === "" ? [] : raw.split("/");
  for (let i = 0; i < names.length; i++) {
    const name = names[i] as string;
    if (name === "..") at.pop();
    else if (name !== "." && name !== "") at.push(name);
    const prefixOfTop = at.length <= top.length && at.every((p, k) => p === top[k]);
    const underTop = at.length >= top.length && top.every((p, k) => p === at[k]);
    steps.push({
      name,
      raw: names.slice(0, i + 1).join("/"),
      ...(underTop ? { inside: at.slice(top.length).join("/") } : {}),
      above: prefixOfTop && !underTop,
    });
  }
  return steps;
}
