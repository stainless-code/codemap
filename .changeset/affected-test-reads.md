---
"@stainless-code/codemap": patch
---

`codemap affected` can now select tests that read a changed file instead of importing it. Declare the link in `.codemap/config.json` as `{ "testReads": [{ "test": "test/source-scan.test.ts", "globs": ["src/**"] }] }`: a matching changed file selects the test at depth 1 over the CLI, MCP and HTTP, even when the file was deleted or never indexed. Entries that match nothing warn instead of failing. No config, no change.
