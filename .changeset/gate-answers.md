---
"@stainless-code/codemap": minor
---

A gate shows the messages of `codemap query`, and a comment always fits on GitHub.

- A gate says when its list is unsafe, for example because imports of the project's own packages can't be followed or `.vue` files aren't read. Before, only `query` said so, and a gate could fail for code that is used without a word about it. All other messages of `query` are there too, such as missing coverage data. They don't change whether a gate passes. With `--json`, they are the list `warnings` on the gate.
- The Markdown of `gate`, `changes` and `pr-comment` stays below the 65,536 characters that GitHub takes. Before, a comment with many failing gates could be refused. Every gate keeps its result. Rows are left out evenly, and each list says how many are missing and which command lists all.
