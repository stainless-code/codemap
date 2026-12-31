/**
 * The one list of pages. Header, sidebar, previous and next links, and the footer
 * of the home page read it, and check-content.ts compares it with the files.
 * The label of a page is `sidebar.label` in the page itself, or its title.
 */
export const header = [
  { label: "Docs", path: "/", href: "/start/introduction" },
  { label: "Agents", path: "/agents" },
  { label: "Compare", path: "/compare" },
  { label: "Roadmap", path: "/roadmap" },
  { label: "Changelog", path: "/changelog" },
];

export const sidebar = [
  {
    label: "Start",
    items: [
      "/start/introduction",
      "/start/quickstart",
      "/start/languages-and-limits",
      "/start/your-code",
    ],
  },
  {
    label: "Guides",
    items: [
      "/guides/who-uses-this",
      "/guides/tests-to-run",
      "/guides/changes",
      "/guides/unused-code",
      "/guides/import-cycles",
      "/guides/copied-code",
      "/guides/rename",
      "/guides/move",
      "/guides/change-code",
      "/guides/search",
      "/guides/import-rules",
      "/guides/coverage-churn",
      "/guides/python",
      "/guides/go",
    ],
  },
  {
    label: "Pull requests",
    items: ["/guides/github-action", "/guides/gates"],
  },
  {
    label: "Good to know",
    items: ["/concepts/index-lifecycle", "/concepts/tenets"],
  },
  {
    label: "Reference",
    items: [
      "/reference/cli",
      "/recipes",
      "/reference/own-recipes",
      "/concepts/schema-overview",
      "/reference/config",
      "/reference/gates",
      "/reference/github-action",
      "/reference/mcp",
      "/reference/formats",
      "/reference/apply",
      "/reference/install",
      "/reference/api",
      "/reference/api/modules",
    ],
  },
];
