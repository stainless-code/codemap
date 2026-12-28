---
"@stainless-code/codemap": patch
---

**A file that is nested thousands of levels deep no longer ends codemap.** One such file, for example 20,000 brackets inside each other, crashed every command that updates the index, and also a running `codemap watch`, `codemap mcp` or `codemap serve`. Now the index is built without the code of that file:

- Codemap names the file in its warning about files with parse errors. The reason, "nested too deeply to parse", is in `errors.log` and in the table `parse_errors`.
- `codemap changes` lists the file as not parsed.
- This covers all kinds of nesting: brackets, functions, JSX, templates, types, long `else if` chains and sums. In n8n and vscode, no file is left out. The deepest code there has about 400 open brackets, and the limit is above 1,500.

A file that hides its nesting on purpose, with brackets in strings or comments, can still end codemap.
