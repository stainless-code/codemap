/**
 * The one list of pages. Header, sidebar, previous and next links, and the footer
 * of the home page read it, and check-content.ts compares it with the files.
 * The label of a page is `sidebar.label` in the page itself, or its title.
 */
export const header = [
  { label: "Docs", path: "/", href: "/start/introduction" },
  { label: "Agents", path: "/agents" },
  { label: "Compare", path: "/compare" },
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
      "/guides/cli-overview",
      "/guides/affected",
      "/guides/changes",
      "/guides/baselines",
      "/guides/apply",
      "/guides/search",
      "/guides/coverage-churn",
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
      "/concepts/schema-overview",
      "/guides/config",
      "/reference/env",
      "/reference/mcp",
      "/reference/formats",
      "/reference/install",
      "/guides/programmatic",
      "/reference/api",
      "/reference/api/modules",
    ],
  },
];
