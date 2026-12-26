---
"@stainless-code/codemap": minor
---

A tool refuses an argument that it doesn't know, over MCP and HTTP. Before, it ignored the argument and answered as if nothing was wrong: with `row_limit` next to `params` instead of inside it, your agent got the first rows and took them for the full list.

- The error names the argument and the ones the tool has. For a parameter of the recipe it shows the right place: `params: {"row_limit":-1}`. The same goes for the statements of `query_batch`, `codemap query batch`, and the options of `gate()` in the Node API.
- If your script sends extra fields to `POST /tool/{name}`, remove them: the answer is a 400 now.
- The description of `impact` says that `line_start` is where the caller is defined, and which recipe gives the line of each call. Agents took the one for the other.
