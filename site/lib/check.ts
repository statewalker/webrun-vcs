// The site's own part of `sw-site check` (site.json `check`): findings the site knows and cannot
// fix yet. The kit is not a dependency of this package (CI fetches it), so its context type is
// spelled out here.
interface CheckContext {
  path: string;
  expect(kind: "console" | "page-error" | "a11y" | "phone-width", message: string | RegExp): void;
}

export default function check({ path, expect }: CheckContext) {
  // Observable Inputs' table scrolls in a box holding nothing a keyboard can focus once its
  // selection checkboxes are off (statewalker/statewalker-root#601 re-implements it).
  if (path === "/examples/object-model/")
    expect("a11y", /^scrollable-region-focusable .*#inputs-/);
}
