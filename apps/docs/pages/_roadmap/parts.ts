/**
 * The parts on /roadmap, in rows from the back to the front. A part that isn't there yet
 * has an issue on GitHub, and scripts/check-roadmap.ts says when that one is closed.
 */
export type State = "today" | "made" | "idea";

export interface Part {
  id: string;
  /** Engraved on the block. */
  name: string;
  state: State;
  question: string;
  text: string;
  /** A page of the docs, for what works today. */
  page?: string;
  /** The issue on GitHub, for the rest. */
  issue?: number;
}

export const COLUMNS = 4;

export const STATES: Record<
  State,
  { label: string; group: string; link: string }
> = {
  today: { label: "Works today", group: "Works today", link: "Read how" },
  made: { label: "Being made", group: "Being made", link: "Follow the work" },
  idea: { label: "An idea", group: "Ideas", link: "Vote for it on GitHub" },
};

export const parts: Part[] = [
  {
    id: "callers",
    name: "Callers",
    state: "today",
    question: "Who uses this function?",
    text: "Its callers with file and line, and the callers behind them.",
    page: "/guides/who-uses-this",
  },
  {
    id: "imports",
    name: "Imports",
    state: "today",
    question: "Which files import this one?",
    text: "In TypeScript and JavaScript, and in Vue, Svelte, Astro and MDX files.",
    page: "/start/languages-and-limits",
  },
  {
    id: "tests",
    name: "Tests",
    state: "today",
    question: "Which tests do I run?",
    text: "The test files that your change can reach.",
    page: "/guides/tests-to-run",
  },
  {
    id: "search",
    name: "Search",
    state: "today",
    question: "Which function has this text?",
    text: "It searches all text files that Git doesn’t ignore, and names the function around a hit.",
    page: "/guides/search",
  },
  {
    id: "changes",
    name: "Changes",
    state: "today",
    question: "What did this branch change?",
    text: "What was added, changed or removed, and who uses it.",
    page: "/guides/changes",
  },
  {
    id: "renames",
    name: "Renames",
    state: "today",
    question: "Can I rename it everywhere?",
    text: "A function, type or variable, in the whole project. You can look at the edits first.",
    page: "/guides/rename",
  },
  {
    id: "methods",
    name: "Methods",
    state: "today",
    question: "Who calls api.save()?",
    text: "Where nothing is uncertain, the call is a direct caller. Otherwise Codemap says that it may be one.",
    page: "/guides/who-uses-this#when-a-caller-may-be-missing",
  },
  {
    id: "big-projects",
    name: "Big projects",
    state: "made",
    question: "Why read all files for one answer?",
    text: "Some questions still read the whole project first. More of them will read only what they need.",
    issue: 553,
  },
  {
    id: "copied-code",
    name: "Copied code",
    state: "idea",
    question: "Where is a copy that someone changed?",
    text: "Codemap finds exact copies today. But people copy, and then change. It could find those copies too.",
    issue: 671,
  },
  {
    id: "python",
    name: "Python",
    state: "idea",
    question: "And my Python code?",
    text: "The same questions for another language, with nothing more to install. Python would be the first.",
    issue: 822,
  },
  {
    id: "routes",
    name: "Routes",
    state: "idea",
    question: "Which method answers this address?",
    text: "From an address such as /users/42 to the method behind it. NestJS would be the first.",
    issue: 624,
  },
  {
    id: "risky-files",
    name: "Risky files",
    state: "idea",
    question: "Which files need tests first?",
    text: "Files that change often, are complex, and have few tests, in one list.",
    issue: 623,
  },
];
