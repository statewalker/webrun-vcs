// What vcs.statewalker.com's chrome shows around every page: the badge, the top bar's links, the
// footer's columns and the home page's hero words, as the Astro site it replaced had them. Pages
// never import this.
import core from "../../packages/vcs-core/package.json" with { type: "json" };

export const repo = "https://github.com/statewalker/webrun-vcs";

// vcs-core's version: the packages are versioned apart (vcs-commands runs ahead of it).
export const badge = `vcs-core v${core.version} · on npm`;

export const header = [
  { label: "Docs", link: "/docs/" },
  { label: "Architecture", link: "/docs/architecture/" },
  { label: "Concepts", link: "/docs/concepts/" },
  { label: "Live examples", link: "/examples/" },
  { label: "Playground", link: "/examples/playground/" },
  { label: "Apps & demos", link: "/docs/apps/" },
  { label: "Use cases", link: "/#use-cases" },
];

export const footer: { title: string; text?: string; links?: { label: string; link: string }[] }[] =
  [
    {
      title: "Learn",
      links: [
        { label: "Getting started", link: "/docs/" },
        { label: "Architecture", link: "/docs/architecture/" },
        { label: "Concepts", link: "/docs/concepts/" },
        { label: "Live examples", link: "/examples/" },
        { label: "Playground", link: "/examples/playground/" },
        { label: "Apps & demos", link: "/docs/apps/" },
      ],
    },
    {
      title: "Project",
      links: [
        { label: "GitHub", link: repo },
        { label: "Changelog", link: `${repo}/blob/HEAD/CHANGELOG.md` },
      ],
    },
    { title: "Licence", text: "MIT" },
  ];

/** The home page's hero: the pill above the headline and its second, gradient line. */
export const hero = {
  eyebrow: "git, in TypeScript · MIT",
  subtitle: "wherever your code does",
};
