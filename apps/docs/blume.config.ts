import { defineConfig } from "blume";
import { orama } from "blume/search";
import { custom, filesystem } from "blume/sources";

import { CURATED_POPULAR } from "./components/curated-popular";
import { header, sidebar } from "./navigation";
import { redirects } from "./redirects";
import { changelogSource } from "./sources/changelog";

const title = "Codemap";
const description =
  "Codemap indexes your code and answers who uses a function, what a change can affect and which tests to run. For developers and coding agents. Free, MIT.";
const site = "https://stainless-code.com";
const repository = "https://github.com/stainless-code/codemap";

/** What an agent needs before it reads a page. `llms.txt` shows it above the list of pages. */
const forAgents = `Use Codemap when you need to know who calls or imports something, what a change reaches, which tests cover it, or which exports nothing uses. For the lines that contain a text, your own search is as good.

Today it reads TypeScript, JavaScript and CSS. In Vue, Svelte, Astro and MDX files it reads only the imports. \`codemap search\` finds a text in every text file that Git doesn't ignore.

Without an install, run \`npx @stainless-code/codemap\` in place of \`codemap\`. The npm package \`codemap\` is another project.

- \`codemap impact <name> --direction up --depth 1\`: the functions that call it
- \`codemap affected --changed-since main\`: the test files that the branch can affect
- \`codemap changes --base main\`: what the branch changed, and who uses that
- \`codemap query --recipe unimported-exports\`: exports that nothing imports
- \`codemap query --recipe unreached-files\`: files that nothing uses
- \`codemap agents install --detect --mcp\`: a skill and the MCP server for the coding agents of a project

On the home page, ${site}/codemap/, you can see these answers for a real project, excalidraw.

The release notes are not in this file. They are at ${site}/codemap/changelog, and most commands in the notes before 0.12 are gone.`;

export default defineConfig({
  title,
  description,

  logo: { image: "/logo.svg", text: "Codemap" },

  footer: {
    links: [
      { label: "Changelog", href: "/changelog" },
      { label: "Website", href: site },
    ],
    socials: {
      github: repository,
    },
  },

  github: {
    owner: "stainless-code",
    repo: "codemap",
    branch: "main",
    dir: "apps/docs",
  },

  lastModified: "git",

  redirects: redirects.map((redirect) => ({ ...redirect, status: 301 })),

  content: {
    sources: [
      filesystem({ root: "content" }),
      custom(
        changelogSource({
          name: "changelog",
          prefix: "changelog",
          owner: "stainless-code",
          repo: "codemap",
          site,
        }),
      ),
    ],
  },

  changelog: {
    description:
      "Every Codemap release, newest first: what is new, what works in another way now, and what to look at before you update.",
  },

  navigation: {
    tabs: header,
    sidebar: { display: "flat", items: sidebar },
  },

  // The full list of colors is in theme.css.
  theme: {
    accent: { light: "#2a55d6", dark: "#7397fa" },
    background: { light: "#ededea", dark: "#111110" },
    radius: "md",
    mode: "system",
    fonts: {
      display: { name: "Inter Tight", weights: ["400..900"] },
      body: { name: "Inter Tight", weights: ["400..900"] },
      mono: "jetbrains-mono",
    },
  },
  search: {
    provider: orama(),
    // Cmd+K empty-state + shared with 404 via CURATED_POPULAR.
    popular: CURATED_POPULAR.map(({ route, label }) => ({
      href: route,
      label,
    })),
  },

  markdown: {
    externalLinks: true,
    code: {
      icons: true,
      theme: {
        light: "github-light-high-contrast",
        dark: "github-dark-default",
      },
    },
  },

  toc: { minHeadingLevel: 2, maxHeadingLevel: 3 },

  export: { epub: true, pdf: true },

  agents: {
    llmsTxt: { details: forAgents },
    agentReadability: true,
  },

  seo: {
    og: {
      enabled: true,
      fonts: [
        { name: "Inter Tight", weight: [400, 600] },
        { name: "JetBrains Mono", weight: 400 },
      ],
      palette: {
        accent: "#3b6cf6",
        background: "#0b0b0a",
        border: "#333331",
        foreground: "#ededea",
        muted: "#a3a39e",
      },
      titles: { "/404": "Page not found" },
    },
    rss: { enabled: true, types: ["changelog"] },
    sitemap: true,
    robots: true,
    structuredData: true,
    software: {
      license: "https://opensource.org/license/mit",
      operatingSystem: "macOS, Linux, Windows",
      price: 0,
      sameAs: [
        repository,
        "https://www.npmjs.com/package/@stainless-code/codemap",
      ],
    },
  },

  deployment: {
    site,
    base: "/codemap",
  },
});
