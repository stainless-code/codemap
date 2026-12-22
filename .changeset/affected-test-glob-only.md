---
"@stainless-code/codemap": patch
---

New `test_glob_only` option for `codemap affected`, the MCP and HTTP `affected` tools, and the `affected-tests` recipe (`--test-glob-only` on the CLI, or `--params test_glob_only=true`). When on, only files matching `test_glob` — or the default `*.test.*` / `*.spec.*` suffixes when no glob is set — are returned, so helper files that merely contain a `test()` call drop out and the list can go straight to the test runner. Off by default; results are unchanged.
