/** Texts below the pins. In `…` is code. */
export const promises = [
  {
    title: "Every caller has an address",
    text: "File, function and line, so you know where to look.",
  },
  {
    title: "It works both ways",
    text: "See what a change can reach, and what the function calls itself.",
  },
  {
    title: "It says how sure it is",
    text: "When a caller may be missing, the answer tells you where to look.",
  },
];

export const problem = {
  before:
    "A text search finds the name, not who calls the function. So you open a file, search for the next name and open the next file. A caller behind other callers is easy to miss.",
  after:
    "The calls are already in the index. You ask, and get the callers with file and line, the callers behind them, and the places to read when one may be missing.",
};

export const asks = [
  {
    question: "Where is it defined?",
    command: "codemap show",
    text: "gives the file and the lines, and the code if you want it.",
    href: "/reference/cli",
  },
  {
    question: "Can I rename this everywhere?",
    command: "codemap rename",
    text: "shows the edits first, and the places to check yourself.",
    href: "/guides/rename",
  },
  {
    question: "Can I change this import everywhere?",
    command: "codemap apply",
    text: "changes imports, props and old names. You see each edit first.",
    href: "/guides/change-code",
  },
  {
    question: "Which files import each other?",
    command: "codemap query -r circular-imports",
    text: "lists each file in a cycle, with the shortest way back to it.",
    href: "/guides/import-cycles",
  },
  {
    question: "Where is code copied?",
    command: "codemap query -r duplicates",
    text: "finds functions with the same body. Copied blocks too, once you turn that on.",
    href: "/guides/copied-code",
  },
  {
    question: "Which complex files change often?",
    command: "codemap query -r churn-complexity",
    text: "puts complexity and the Git history together.",
    href: "/guides/coverage-churn",
  },
  {
    question: "Does the UI import server code?",
    command: "codemap boundaries",
    text: "lists the imports that break your rules.",
    href: "/guides/import-rules",
  },
  {
    question: "How do I keep new problems out?",
    command: "codemap gate",
    text: "fails a pull request on limits that you set, such as a new import cycle.",
    href: "/guides/gates",
  },
  {
    question: "Can I ask something else?",
    command: "codemap query",
    text: "runs a ready-made recipe, or your own SQL.",
    href: "/recipes",
  },
];

/** The parts of the answer in `Sample.astro`, in its order. */
export const parts = [
  {
    title: "How many",
    text: "The callers, the calls and the files they are in.",
  },
  { title: "How sure", text: "What it couldn’t follow, and where to look." },
  { title: "Where", text: "The folders, so you see how far it goes." },
  {
    title: "The calls",
    text: "Each with its line, the function around it and the code.",
  },
];

export const steps = [
  {
    title: "Index",
    text: "Your first question reads the project into one SQLite file. After that it reads what changed.",
    command: "codemap",
  },
  {
    title: "Ask",
    text: "Use a command, a ready-made recipe or your own SQL.",
    command: "codemap impact hashContent",
  },
  {
    title: "Decide",
    text: "Act on the answer, or set a limit that each pull request has to keep.",
    command: "codemap gate",
  },
];

export const places = [
  {
    title: "Terminal",
    text: "For you, or for a whole team in its project.",
    command: "npm i -D @stainless-code/codemap",
    href: "/start/quickstart",
  },
  {
    title: "Coding agent",
    text: "Adds the skill and the MCP server to the agents that it finds.",
    command: "npx @stainless-code/codemap agents install --detect --mcp",
    href: "/agents",
  },
  {
    title: "Pull request",
    text: "A comment says what the change touches. The check can fail on your limits.",
    command: "uses: stainless-code/codemap@v0",
    href: "/guides/github-action",
  },
];

export const facts = [
  {
    title: "Languages",
    text: "Today: TypeScript, JavaScript, Vue, Python, Go and CSS, and the imports of Svelte, Astro and MDX files.",
    href: "/start/languages-and-limits",
    link: "Languages and limits",
  },
  {
    title: "Your code stays with you",
    text: "The index is one file in your project. Codemap uploads no code and no usage data.",
    href: "/start/your-code",
    link: "What uses the network",
  },
  {
    title: "It says when it isn’t sure",
    text: "When it knows that a caller may be missing, it tells you and lists the places to read. It doesn’t work out types.",
    href: "/start/languages-and-limits#what-it-cant-tell-you",
    link: "What it can’t tell you",
  },
  {
    title: "Free",
    text: "MIT licence, also at work. No account.",
    href: "/start/your-code#cost-and-licence",
    link: "Licence",
  },
];
