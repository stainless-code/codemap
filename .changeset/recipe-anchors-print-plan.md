---
"@stainless-code/codemap": patch
---

Recipes declare an `anchor` (`symbol`, `file`, or `global`) in their Markdown frontmatter; recipes that omit it derive one from their params and fall back to `global`. `codemap query --recipe <id> --params … --print-plan` prints the files a scoped index would need for that run — the symbol's declaring files plus one import hop out, a file with its imports and importers, or `full` for whole-repo recipes — without indexing or executing the query. It reads the existing index when present and otherwise says so and falls back to a whole-word text scan. `codemap recipes` and `codemap query --recipes-json` expose the resolved anchor on every entry.
