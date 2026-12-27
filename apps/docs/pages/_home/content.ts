/** Texts of the home page. The numbers have a line in docs/benchmark.md, "Numbers on the website". */
export const example = {
  lang: "bash",
  code: `$ codemap impact bumpVersion --direction up --depth 1   # up: who calls it. 1: only direct callers
  [1] up called_by duplicateElement (packages/element/src/duplicate.ts)
  [1] up called_by reconcileDuplicatedElements (packages/element/src/duplicate.ts)
  [1] up called_by convertElementType (packages/excalidraw/components/ConvertElementTypePopup.tsx)
  [1] up called_by convertElementTypes (packages/excalidraw/components/ConvertElementTypePopup.tsx)
  [1] up called_by bumpElementVersions (packages/excalidraw/data/restore.ts)
  [1] up called_by restoreElement (packages/excalidraw/data/restore.ts)
  [1] up called_by restoreElements (packages/excalidraw/data/restore.ts)
  [1] up called_by handleSubmit (packages/excalidraw/wysiwyg/textWysiwyg.tsx)`,
};

export const facts = [
  {
    label: "Languages",
    text: "Today: TypeScript, JavaScript and CSS. In Vue, Svelte, Astro and MDX files it reads the imports. Its text search works in every file that Git doesn't ignore.",
    href: "/start/languages-and-limits",
    link: "Languages and limits",
  },
  {
    label: "Cost",
    text: "Free and open source (MIT), also at work. No account.",
    href: "/start/your-code#cost-and-licence",
    link: "Licence",
  },
  {
    label: "Your code",
    text: "Stays on your machine. Codemap uploads no code and no usage data.",
    href: "/start/your-code",
    link: "What uses the network",
  },
];

export const questions = [
  {
    question: "Who uses this function?",
    command: "codemap impact <name>",
    href: "/reference/cli#lookups--graphs",
  },
  {
    question: "Which tests do I run for my change?",
    command: "codemap affected --changed-since main",
    href: "/guides/affected",
  },
  {
    question: "What did this branch change, and who uses that?",
    command: "codemap changes --base main",
    href: "/guides/changes",
  },
  {
    question: "Which exports does nobody import?",
    command: "codemap query --recipe unimported-exports",
    href: "/recipes#usage--boundaries",
  },
  {
    question: "Which function shows this error message?",
    command: "codemap search 'Failed to fetch'",
    href: "/guides/search",
  },
];

export const places = [
  {
    title: "In your terminal",
    text: "Ask before you change something. You run no server, and the index updates itself when you ask.",
    href: "/start/quickstart",
  },
  {
    title: "In your coding agent",
    text: "One command sets up Claude Code, Cursor, Codex, Copilot or Gemini. The agent then asks the same questions.",
    href: "/agents",
  },
  {
    title: "On pull requests",
    text: "A GitHub Action writes one comment: what changed, who uses it, which tests reach it. The check fails only on limits that you set.",
    href: "/guides/github-action",
  },
];

export const limits = [
  {
    title: "Facts, no grades",
    text: "Codemap says that a function has 760 lines. Whether that is too long is up to you.",
    href: "/concepts/tenets",
  },
  {
    title: "It tells you when a caller may be missing",
    text: "It doesn't work out types. Where it can't tell what a call leads to, it lists the places to read.",
    href: "/start/languages-and-limits#what-it-cant-tell-you",
  },
  {
    title: "Other tools do other jobs better",
    text: "knip removes unused code. rg finds plain text faster. Your editor knows the types.",
    href: "/compare",
  },
];
