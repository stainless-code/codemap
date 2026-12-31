/** What the MCP tools are for. Their arguments come from the server itself. */
export const toolGroups: { title: string; tools: Record<string, string> }[] = [
  {
    title: "Ask about code",
    tools: {
      context: "An overview of the project, to start with",
      show: "Where a name is defined, with `source` also the code",
      impact: "Who uses a function, class or file, and what it uses",
      trace: "The shortest way from one function to another",
      explore: "A function with its callers and what it calls, with their code",
      search: "Lines with a text in any file, and the function around each",
    },
  },
  {
    title: "Ask with recipes and SQL",
    tools: {
      query_recipe: "One of the [recipes](/recipes)",
      query: "Your own [SQL](/concepts/schema-overview)",
      query_batch: "Several queries at once",
    },
  },
  {
    title: "Check a change",
    tools: {
      changes: "What a branch changed, and who uses that",
      affected: "The tests to run",
      gate: "Whether the [gates](#gate-evaluation) are within their limits",
      decision_surface:
        "Rows with ids that a review [can cite](#citing-findings)",
      verify: "Whether cited rows are still true",
    },
  },
  {
    title: "Write something",
    tools: {
      apply:
        "Writes edits into your files, from a recipe or your own `rows`. [Apply edits](/reference/apply)",
      move: "[Moves a file or a folder](/guides/move) and corrects the imports",
      ingest_coverage: "Loads a [coverage report](/guides/coverage-churn)",
      save_baseline:
        "Saves the rows of a query as a [list](/reference/cli#saved-lists)",
      list_baselines: "Names the saved lists",
      drop_baseline: "Deletes one",
    },
  },
];
