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

Today it reads TypeScript, JavaScript and CSS. In Vue, Svelte, Astro and MDX files it reads only the imports. \`codemap search\` finds a text in every file that Git doesn't ignore.

Without an install, run \`npx @stainless-code/codemap\` in place of \`codemap\`. The npm package \`codemap\` is another project.

- \`codemap impact <name> --direction up --depth 1\`: the functions that call it
- \`codemap affected --changed-since main\`: the test files that the branch can affect
- \`codemap changes --base main\`: what the branch changed, and who uses that
- \`codemap query --recipe unimported-exports\`: exports that nothing imports
- \`codemap agents install --detect --mcp\`: a skill and the MCP server for the coding agents of a project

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

  // Accent + zinc backgrounds; full token map in theme.css.
  theme: {
    accent: { light: "#1d4ed8", dark: "#60a5fa" },
    background: { light: "#fafafa", dark: "#18181b" },
    radius: "sm",
    mode: "system",
    fonts: {
      display: "inter-tight",
      body: "inter",
      mono: "geist-mono",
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
      theme: { light: "github-light", dark: "github-dark" },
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
      titles: {
        "/": "Codemap: who uses this? What breaks if I change it?",
        "/404": "Page not found",
      },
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
