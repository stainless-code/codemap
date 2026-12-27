/** The keys below the wall. `scripts/wall-data.ts` runs the commands and stores what they answer. */
export const questions = {
  uses: {
    label: "Who uses this?",
    href: "/guides/who-uses-this",
    name: "pointFrom",
  },
  tests: {
    label: "Which tests do I run?",
    href: "/guides/tests-to-run",
    command: "codemap affected excalidraw-app/collab/Collab.tsx",
  },
  changes: {
    label: "What did this branch change?",
    href: "/guides/changes",
    command: "codemap changes --base HEAD~1",
  },
  unused: {
    label: "What does nobody import?",
    href: "/guides/unused-code",
    command:
      "codemap query --recipe unimported-exports --params row_limit=-1 --summary",
  },
  error: {
    label: "Where does this error come from?",
    href: "/guides/search",
    command: "codemap search 'Failed to load the minimap'",
  },
} as const;
