---
"@stainless-code/codemap": patch
---

`codemap affected` no longer reports a complete list (`terminated_by: "exhausted"`) when a test imports one of this project's own packages by name but that import lands on build output or cannot be mapped to the package's source — a workspace package whose entry is `dist/…`, a custom `exports` condition, or a self-name import. Those runs now report `"unresolved"` and warn, naming the package, over the CLI, MCP and HTTP, with or without an index.
