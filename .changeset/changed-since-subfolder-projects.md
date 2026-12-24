---
"@stainless-code/codemap": patch
---

`affected` and `query --changed-since` (`changed_since` over MCP and HTTP) now work when the project is a folder inside its git repository, such as a package of a monorepo. Before, they found no changed files there, so `affected` listed no tests. Changed files outside the project are ignored.
