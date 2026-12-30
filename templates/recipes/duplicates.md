---
anchor: global
category: Code shape
identity:
  - file_path
  - name
  - kind
group:
  column: body_hash
  noun: group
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
    description: Optional file_path prefix, for example a folder such as src/lib/ (default ""; a literal prefix, not a LIKE pattern)
  - name: min_body_lines
    type: number
    required: false
    default: 6
    description: Minimum function span in lines (default 6; leaves out one-liners and small constructors)
  - name: include_tests
    type: boolean
    required: false
    default: false
    description: Include copies in test files (test suites, *.test.* / *.test-d.* / *.spec.* / *.e2e.*, and test, tests, __tests__ or __mocks__ folders)
  - name: group_limit
    type: number
    required: false
    default: 20
    no_limit: -1
    description: Maximum groups to return, with 10 places each (default 20; -1 for all groups with all places)
actions:
  - type: review-duplicate-bodies
    auto_fixable: false
    description: "These function bodies have the same structure; names and literal values may differ. Compare them with `codemap show <name> --source`."
---

Functions whose bodies have the same structure, grouped, most repeated lines first; 20 groups by default.

Symbols whose **`body_hash`** collides — structurally identical function bodies (top-level `function`, named arrow/const inits, class methods/getters/setters). Distinct from token-level copy-paste / suffix-array duplication engines.

```bash
codemap query --recipe duplicates
codemap query --recipe duplicates --params path_prefix=src/lib/
codemap query --recipe duplicates --params min_body_lines=2
codemap query --recipe duplicates --params include_tests=true
```

Unrelated functions can share a group when their control flow has the same shape, and so can a sync and an async function with the same body; `codemap show <name> --source` shows the code. The groups with the most repeated lines come first (the lines of all copies but one). Results cap at `group_limit` groups (default 20) and 10 places per group; `duplicate_count` is the real number of places, and `group_limit=-1` lists all of them. If groups are cut, a message names the total. A gate, `--summary` and `--group-by` count groups, not places. Tests are left out unless `include_tests=true`.
