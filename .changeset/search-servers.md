---
"@stainless-code/codemap": minor
---

**`search` is now a tool over MCP and HTTP, with the same answer as `codemap search`.** Your agent finds an error message, a setting or a CSS class in any file and sees which function each line is in.

```json
{ "texts": ["Cannot read"], "only": "code", "in": "packages/core" }
```

- The answer is the short text of the command, or the object of `--json` with `format: "json"`.
- It reads the files as they are now and doesn't wait for the index. Other tools go on answering while it searches.
- Two searches run at a time, more wait their turn. A cancelled call stops its search. An answer of more than 10,000 lines is refused.
- It is for the times when you need that function next, for example for `impact`. For the lines alone, an agent's own search is as good. `codemap skill search` says more.
