---
"@stainless-code/codemap": minor
---

**`codemap query --text <text>` gives your SQL every line with that text as the table `hits`.** So you can join a text search with functions, coverage and Git history:

```bash
codemap query --text localStorage "
  SELECT h.file_path, h.line_start, s.name, s.complexity
  FROM hits h JOIN symbols s ON s.id = h.symbol_id"
```

- `--regex`, `-i`, `-w` and `--in` work as in `codemap search`. Over MCP and HTTP, `query` takes `texts`, `regex`, `ignore_case`, `whole_word` and `in`.
- The table exists for this one query and is never stored. What wasn't searched, such as binary files, is said next to the rows, and so are files that are newer than the index.
- A server refuses more than 200,000 lines or 30 million characters, and says how to narrow the search. The command has no limit.
- The new recipe `find-text` lists the lines without SQL, and a gate can use it: [no `localStorage` outside of `src/data`](https://github.com/stainless-code/codemap/blob/main/apps/docs/content/guides/gates.mdx), counted only where a pull request adds it.
- Your own recipes can do the same: read `hits` and declare a parameter `text`, with a `?` for it in the SQL as for every parameter: `WITH params(text) AS (SELECT ?) SELECT file_path, line_start FROM hits`.
