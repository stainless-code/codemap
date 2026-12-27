export const SEARCH_ARGS = {
  texts: { needs: "what to search for? For example 'Cannot read'." },
  in: { needs: "needs a folder, file or pattern." },
  only: { needs: "needs code, tests or other." },
  context: { min: 0, needs: "needs a number of lines." },
  limit: { min: -1, needs: "needs a whole number, or -1 for all." },
} as const;
