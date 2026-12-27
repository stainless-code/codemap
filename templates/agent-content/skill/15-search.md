---
topic: search
when: Use when you look for a text, such as an error message, a setting or a CSS class, and want to know which function it is in.
---

**`codemap search <text>...`** (MCP and HTTP: `search` with `{texts}`) lists every line that contains a text, in all files that Git doesn't ignore, and the function around it. It reads the files as they are now and needs no index.

- **Use it for** an error message, an environment variable, a storage key, a CSS class, a comment, and for files without symbols: `.env`, `.vue`, `.html`, `.md`.
- **Not for a name.** `show` finds where it is defined, `impact` who calls it, also where the call is written in another way.
- **Several texts** find the lines with any of them. `regex: true` makes them JavaScript regular expressions, line by line.
- **Too many lines?** The first line has the full number. Narrow with `in` (a folder, a file or a pattern such as `*.vue`) or `only` (`code`, `tests` or `other`). `limit: -1` shows all, at most 10,000.
- **Nothing found?** The answer says how many lines match in any case and which files weren't searched. A text that the code puts together isn't found as a whole: try a shorter part.
- **The next step:** `impact` with the name of the function and `in` with its file.

```text
$ codemap search 'Cannot ${' --only code
4 lines in 3 files contain "Cannot ${" in code.
code
packages/core/router/router-explorer.ts
  applyHostFilter  360-447  in RouterExplorer
    442: () => new NotFoundException(`Cannot ${method} ${url}`),
...
```

`360-447` are the lines of the function, and `RouterExplorer` is the class around it. `format: "json"` (`--json`) gives rows with `file_path`, `line_start`, `text` and `symbol`.
