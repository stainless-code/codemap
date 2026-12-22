---
"@stainless-code/codemap": patch
---

While `serve`, `mcp` or `watch` watches a Git project, files that `.gitignore` excludes now stay out of the index, as with a full index. Tracked files stay in. A change to a `.gitignore` or `.git/info/exclude` takes effect while the watcher runs.
