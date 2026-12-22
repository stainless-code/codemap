---
"@stainless-code/codemap": patch
---

While `serve`, `mcp` or `watch` watches a project, new files now get into the index by the same rules as a full index:

- Files that `.gitignore` excludes stay out. Tracked files stay in. A change to a `.gitignore` or `.git/info/exclude` takes effect while the watcher runs.
- `include` in your config applies. With the default, the watcher now also picks up documents, data files and shell scripts.
