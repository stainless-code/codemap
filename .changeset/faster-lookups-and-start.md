---
"@stainless-code/codemap": patch
---

Lookups and server starts are faster.

- The MCP server answers sooner after it starts. In a project with 36,000 files, the first answer no longer waits two seconds for counts that nobody reads.
- The check for changed files before `show`, `query` and the other lookups asks Git and looks at the files at the same time. When something changed, the update no longer repeats that check.
- A query that updates the index first no longer counts the rows of every table, and reads the import statistics again only when a file changed.
- After a commit, `show`, `impact` and queries that don't read `file_churn` no longer walk the Git history first. The next query that reads `file_churn` still sees every commit.
- Every command starts faster, because it loads the parser, the resolver and the other large packages only when it needs them. In a small project, `show` and `impact` take about 40% less time.
