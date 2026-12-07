// The playground: one repository the visitor drives (edit, commit, branch, switch, merge). The
// cell that mounts it shows git's own status and graph after every action; unlike the example
// steps, its actions change one repository in place.
import "./git-demo.css";
import { type Repo, Workspace } from "./git-demo.js";
import { renderSnapshot } from "./render.js";

/** A new playground repository: two files, one commit on `main`. */
export async function createPlaygroundRepo(): Promise<Repo> {
  const repo = await Workspace.create().repo();
  await repo.write("README.md", "# Playground\n\nEdit me, then commit.\n");
  await repo.write("src/hello.ts", 'export const hello = "world";\n');
  await repo.commitAll("Initial commit");
  return repo;
}

/** `git merge <branch>`: git's status word, and the conflicting paths if any. */
export async function mergeBranch(repo: Repo, branch: string) {
  const result = await repo.git
    .merge()
    .include(branch)
    .setMessage(`Merge branch '${branch}'`)
    .call();
  const conflicts = String(result.status) === "conflicting" ? [...(result.conflicts ?? [])] : [];
  return { status: String(result.status), conflicts: conflicts.map(String) };
}

function control<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { "data-pg"?: string } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { "data-pg": name, ...rest } = props;
  Object.assign(node, rest);
  if (name) node.dataset.pg = name;
  return node;
}

/** The playground widget, over a new repository; `Reset` starts again. */
export async function playground(): Promise<HTMLElement> {
  let repo = await createPlaygroundRepo();

  const path = control("input", {
    "data-pg": "path",
    value: "README.md",
    placeholder: "path",
    ariaLabel: "File path",
  });
  const editor = control("textarea", { "data-pg": "editor", rows: 5, ariaLabel: "File content" });
  const save = control("button", { "data-pg": "save", type: "button", textContent: "Save file" });
  const remove = control("button", { "data-pg": "remove", type: "button", textContent: "Delete" });
  const message = control("input", {
    "data-pg": "message",
    placeholder: "commit message",
    ariaLabel: "Commit message",
  });
  const commit = control("button", {
    "data-pg": "commit",
    type: "button",
    textContent: "Commit all",
  });
  const newBranch = control("input", {
    "data-pg": "new-branch",
    placeholder: "new branch",
    ariaLabel: "New branch name",
  });
  const create = control("button", {
    "data-pg": "create",
    type: "button",
    textContent: "Create & switch",
  });
  const branches = control("select", { "data-pg": "branches", ariaLabel: "Branch" });
  const switchTo = control("button", {
    "data-pg": "switch",
    type: "button",
    textContent: "Switch",
  });
  const merge = control("button", {
    "data-pg": "merge",
    type: "button",
    textContent: "Merge into current",
  });
  const reset = control("button", { "data-pg": "reset", type: "button", textContent: "Reset" });
  const fileList = control("ul", { className: "git-files git-playground-files" });
  const state = control("div", { className: "git-playground-state" });
  const messages = control("pre", { className: "git-text", "data-pg": "messages" });
  messages.textContent = "Ready.";

  const say = (line: string) => {
    messages.textContent = `${line}\n${messages.textContent ?? ""}`.slice(0, 4000);
  };

  async function open(file: string) {
    path.value = file;
    editor.value = await repo.read(file).catch(() => "");
  }

  async function refresh() {
    const snapshot = await repo.workspace.snapshot(repo.dir);
    state.replaceChildren(renderSnapshot(snapshot));
    fileList.replaceChildren(
      ...snapshot.files.map(({ path: file }) => {
        const button = control("button", { type: "button", textContent: file });
        button.dataset.pgFile = file;
        button.addEventListener("click", () => open(file));
        const item = control("li");
        item.append(button);
        return item;
      }),
    );
    const names = (await repo.git.branchList().call()).map((ref) =>
      String(ref.name).replace(/^refs\/heads\//, ""),
    );
    branches.replaceChildren(
      ...names.map((name) => control("option", { value: name, textContent: name })),
    );
    const other = names.find((name) => name !== snapshot.branch);
    if (other) branches.value = other;
  }

  /** Runs one action: its message, or git's error, then the new state. */
  function act(button: HTMLButtonElement, run: () => Promise<string>) {
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        say(await run());
      } catch (error) {
        say(`error: ${(error as Error)?.message ?? error}`);
      } finally {
        await refresh();
        button.disabled = false;
      }
    });
  }

  act(save, async () => {
    await repo.write(path.value, editor.value);
    return `wrote ${path.value}`;
  });
  act(remove, async () => {
    await repo.remove(path.value);
    return `deleted ${path.value}`;
  });
  act(commit, async () => {
    const id = await repo.commitAll(message.value || "Update");
    message.value = "";
    return `[${id.slice(0, 7)}] committed`;
  });
  act(create, async () => {
    const name = newBranch.value.trim();
    if (!name) throw new Error("name the branch first");
    await repo.git.checkout().setName(name).setCreateBranch(true).call();
    newBranch.value = "";
    return `switched to a new branch '${name}'`;
  });
  act(switchTo, async () => {
    await repo.git.checkout().setName(branches.value).call();
    await open(path.value);
    return `switched to '${branches.value}'`;
  });
  act(merge, async () => {
    const { status, conflicts } = await mergeBranch(repo, branches.value);
    await open(path.value);
    return conflicts.length
      ? `merge ${branches.value}: ${status} in ${conflicts.join(", ")}; fix the files, then commit`
      : `merge ${branches.value}: ${status}`;
  });
  act(reset, async () => {
    repo = await createPlaygroundRepo();
    await open("README.md");
    return "a new repository";
  });

  // A field and its buttons: fields share one column and the buttons start at one edge.
  const row = (field: HTMLElement, ...buttons: HTMLButtonElement[]) => {
    const actions = control("div", { className: "git-playground-actions" });
    actions.append(...buttons);
    const div = control("div", { className: "git-playground-row" });
    div.append(field, actions);
    return div;
  };
  // not-content: Starlight's prose spacing (a margin above each sibling) would misalign the form.
  const root = control("div", { className: "git-playground not-content" });
  root.dataset.playground = "";
  root.append(
    row(path, save, remove),
    editor,
    row(message, commit),
    row(newBranch, create),
    row(branches, switchTo, merge, reset),
    fileList,
    messages,
    state,
  );
  await open("README.md");
  await refresh();
  return root;
}
