// The site's own part of `sw-site check`: findings the site knows and cannot fix yet.
import type { CheckContext } from "@statewalker/site-astro/check";

export default function check({ path, expect }: CheckContext) {
  // Observable Inputs' table scrolls in a box holding nothing a keyboard can focus once its
  // selection checkboxes are off (statewalker/statewalker-root#601 re-implements it).
  if (path === "/examples/object-model/")
    expect("a11y" as never, /^scrollable-region-focusable .*#inputs-/);
}
