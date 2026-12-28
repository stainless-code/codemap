/** The keys below the pins. `scripts/wall-data.ts` runs the commands and stores what they answer. */
export const questions = {
  uses: {
    label: "Who uses this?",
    href: "/guides/who-uses-this",
    name: "hashContent",
  },
  tests: {
    label: "Which tests do I run?",
    href: "/guides/tests-to-run",
    command: "codemap affected src/application/search-engine.ts",
  },
  changes: {
    label: "What did this branch change?",
    href: "/guides/changes",
    command: "codemap changes --base @stainless-code/codemap@0.16.0",
  },
  unused: {
    label: "What does nobody import?",
    href: "/guides/unused-code",
    command:
      "codemap query --recipe unimported-exports --params path_prefix=src/,row_limit=-1 --summary",
  },
  error: {
    label: "Where does this error come from?",
    href: "/guides/search",
    command: "codemap search 'Could not read the refreshed index'",
  },
} as const;
