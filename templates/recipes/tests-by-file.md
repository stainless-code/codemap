---
anchor: global
category: Symbol & reference lookup
identity:
  - file_path
  - framework
actions:
  - type: review-test-files
    description: "How many suites, tests, skipped, `.only` and todo tests this file declares, and with which framework."
---

How many tests each file has, how many of them are skipped or run alone, and with which framework.

```bash
codemap query --recipe tests-by-file
```

`framework` is detected per file from imports — `vitest` / `jest` / `bun-test` / `node-test` / `mocha` / `unknown` (legacy mocha-style global describes with no imports).
