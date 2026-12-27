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
- `codemap skill search` says when to use it.

Also fixed in the command: a search while a server updates the index could name a function of the file's new version for a line of the old one, and in a project where only a server had run, files that Codemap itself writes were searched.
