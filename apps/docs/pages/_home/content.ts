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
    "The calls are already in the index. You ask, and get the callers with file and line, also those that reach it through others.",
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
    question: "How do I stop it getting worse?",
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
    text: "Its line, the function around it and the code.",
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
    text: "You get facts, not a grade. What they mean is up to you.",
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
    text: "Comments what the change touches, and can fail on your limits.",
    command: "uses: stainless-code/codemap@v0",
    href: "/guides/github-action",
  },
];

export const facts = [
  {
    title: "Languages",
    text: "Today: TypeScript, JavaScript and CSS, and the imports of Vue, Svelte, Astro and MDX files.",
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
    title: "It says when it isn't sure",
    text: "Codemap doesn't work out types. When it knows that a caller may be missing, it tells you and lists the places to read.",
    href: "/start/languages-and-limits#what-it-cant-tell-you",
    link: "What it can't tell you",
  },
  {
    title: "Free",
    text: "MIT licence, also at work. No account.",
    href: "/start/your-code#cost-and-licence",
    link: "Licence",
  },
];
