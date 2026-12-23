---
"@stainless-code/codemap": patch
---

Lookups and server starts are faster.

- Every command starts faster, because it loads the parser, the resolver and the other large packages only when it needs them. In a small project, `show` and `impact` take about a quarter less time.
- The MCP server no longer counts and checks the whole project for its instructions. With 36,000 files, the first `show` after a start is answered in half the time.
- The check for changed files before an answer asks Git and looks at the files at the same time. When something changed, the update no longer repeats that check, and it counts the rows of the index only when you run `codemap` itself.
- After a commit, `show`, `impact` and queries that don't read `file_churn` no longer go through the Git history first. With 36,000 files, the first query after a commit takes 0.3 seconds instead of 2.6. The next query that reads `file_churn` still sees every commit.

Two answers are more reliable:

- A file that is committed while codemap looks for changes is no longer missing from that answer.
- When the background update of a server fails, the next lookups try again and report the error instead of answering from the old index.
