---
anchor: global
category: Smells & quality
identity:
  - name
  - kind
  - file_path
  - body_hash
  - body_line_count
  - duplicate_count
params:
  - name: min_count
    type: number
    required: false
    default: 2
    description: Minimum symbols sharing the same body_hash to surface (default 2)
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Optional file_path prefix filter (empty = all indexed paths)
  - name: min_body_lines
    type: number
    required: false
    default: 6
    description: Minimum function span in lines (default 6; leaves out one-liners and small constructors)
  - name: include_tests
    type: boolean
    required: false
    default: false
    description: Include copies in test files (test suites, *.test.* / *.spec.* / *.e2e.*, and test, tests, __tests__ or __mocks__ folders)
actions:
  - type: review-duplicate-bodies
    auto_fixable: false
    description: "Function bodies with identical structural body_hash — rename-insensitive (identifiers and literal values erased). Triage with snippet; extract shared helper when confirmed."
---

Symbols with matching structural body hashes when looking for repeated implementations to consolidate.

Symbols whose **`body_hash`** collides — structurally identical function bodies (top-level `function`, named arrow/const inits, class methods/getters/setters). Distinct from token-level copy-paste / suffix-array duplication engines.

```bash
codemap query --recipe duplicates
codemap query --recipe duplicates --params path_prefix=src/lib/
codemap query --recipe duplicates --params min_body_lines=2
codemap query --recipe duplicates --params include_tests=true
```

False positives are possible when unrelated functions share the same control-flow skeleton, or when sync vs async / generator flags differ but the block body matches — use `codemap snippet` before refactoring. The groups with the most repeated lines come first (the lines of all copies but one). Results cap at 50 groups, never cutting one; `total_groups` on every row says how many match. Tests are left out unless `include_tests=true`.
