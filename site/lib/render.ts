// What the example pages' cells display: a step's repositories as panes (graph, status, files)
// and command output as text. Colors come from Starlight's variables, so the panes follow the
// site's design and its light and dark themes.
import "./git-demo.css";
import type { Snapshot, Step } from "./git-demo.js";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

function pane(title: string, body: Node): HTMLElement {
  return el("section", "git-pane", el("h4", "git-pane-title", title), body);
}

/** A unified diff (`git diff`'s output): a `diff --git` header or a hunk header first. */
const DIFF_START = /^(diff --git |@@ )/m;

/** The class a diff line gets: added, removed, a hunk header, or none. */
function diffLineClass(line: string): string {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) return "";
  if (line.startsWith("+")) return "git-diff-add";
  if (line.startsWith("-")) return "git-diff-del";
  if (line.startsWith("@@")) return "git-diff-hunk";
  return "";
}

/** Text as git prints it (status, log, diff): a preformatted block, a diff's lines coloured. */
export function text(value: string, className = ""): HTMLElement {
  const content = value.replace(/\n$/, "") || "(nothing)";
  if (!DIFF_START.test(content)) return el("pre", `git-text ${className}`.trim(), content);
  const lines = content.split("\n");
  return el(
    "pre",
    `git-text ${className}`.trim(),
    ...lines.flatMap((line, i) => {
      const cls = diffLineClass(line);
      const node: Node | string = cls ? el("span", cls, line) : line;
      return i < lines.length - 1 ? [node, "\n"] : [node];
    }),
  );
}

/** One repository: its branch, `git log --graph`, `git status` and its worktree files. */
export function renderSnapshot(snapshot: Snapshot): HTMLElement {
  const files = el(
    "ul",
    "git-files",
    ...snapshot.files.map(({ path, text: content }) =>
      el("li", "", el("code", "git-file-name", path), text(content, "git-file-text")),
    ),
  );
  if (!snapshot.files.length) files.append(el("li", "git-empty", "(no files)"));
  return el(
    "div",
    "git-repo",
    el(
      "header",
      "git-repo-header",
      el("code", "", snapshot.dir),
      " on ",
      el("strong", "", snapshot.branch),
    ),
    el(
      "div",
      "git-panes",
      pane("git log --graph --oneline --all", text(snapshot.log || "(no commits yet)")),
      pane("git status", text(snapshot.status)),
      pane("worktree", files),
    ),
  );
}

/** A step: its label and each repository it left, `/demo` first unless `dirs` orders them. */
export function render(step: Step, dirs?: string[]): HTMLElement {
  const snapshots = dirs
    ? dirs.map((dir) => {
        const found = step.snapshots.find((s) => s.dir === dir);
        if (!found) throw new Error(`no repository in ${dir} after "${step.label}"`);
        return found;
      })
    : [...step.snapshots].sort((a, b) => Number(b.dir === "/demo") - Number(a.dir === "/demo"));
  // not-content: Starlight's prose spacing stays out of the panes.
  return el(
    "figure",
    "git-step not-content",
    el("figcaption", "git-step-label", step.label),
    ...snapshots.map(renderSnapshot),
  );
}
