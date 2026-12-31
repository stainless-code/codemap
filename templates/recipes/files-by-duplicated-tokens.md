---
anchor: global
category: Code shape
measure:
  column: duplicated_tokens
  things: files with copied code
  path: file_path
params:
  - name: min_tokens
    type: number
    required: false
    default: 40
    changes_value: true
    description: Minimum repeated run length in code tokens (default 40; structure markers do not count, and the index never stores anything shorter than its configured clones.minTokens)
  - name: path_prefix
    type: string
    required: false
    default: ""
    no_limit: ""
    description: Optional file_path prefix filter (default ""; a literal prefix, not a LIKE pattern; every column except total_tokens is counted within it)
  - name: row_limit
    type: number
    required: false
    default: 20
    no_limit: -1
    description: Maximum files to return (default 20)
  - name: include_tests
    type: boolean
    required: false
    default: false
    changes_value: true
    description: Include copies in test files (test suites, *.test.* / *.test-d.* / *.spec.* / *.e2e.*, and test, tests, __tests__ or __mocks__ folders)
  - name: include_imports
    type: boolean
    required: false
    default: false
    changes_value: true
    description: Include copies that are only a list of imports
actions:
  - type: review-clone-span
    auto_fixable: false
    description: "The file holds `duplicated_tokens` of code that also stands elsewhere. The recipe `clones` lists the places."
---

Files ranked by duplicated code tokens: where copied code is concentrated.

One row per file that contains duplicated code: `file_path`, `duplicated_tokens` (the ranking count), `total_tokens`, `clone_count`, `group_count`, and `shared_with_files`. Ties sort by `file_path`. Empty when the detector is off, which is the default; then a message says so, and a gate on this recipe fails. To use it, turn it on with `clones: { enabled: true }` in the config, or run `codemap --with-clones`. TS/JS only today.

- `duplicated_tokens`: distinct code tokens covered by the file's clone spans. A token counts once, however many groups cover it.
- `total_tokens`: all code tokens in the file. Structure markers do not count in either number.
- `clone_count`: clone spans in the file. `group_count`: distinct clone groups. `shared_with_files`: other files that share at least one group.
- `path_prefix` and `min_tokens` narrow every column, except that `total_tokens` always covers the whole file.

```bash
codemap query --recipe files-by-duplicated-tokens
codemap query --recipe files-by-duplicated-tokens --params path_prefix=src/lib/
codemap query --recipe files-by-duplicated-tokens --params min_tokens=80,row_limit=10
```

**`files-by-duplicated-tokens` vs `clones` vs `duplicates`:** `files-by-duplicated-tokens` ranks files, `clones` lists each copied span, and `duplicates` compares whole function bodies without the opt-in.

Tests are left out unless `include_tests=true`. Copies that are only a list of imports don't count, and a message says how many there are; `include_imports=true` counts them. The index drops runs repeated more than 100 times as boilerplate, so a very repetitive project can hold more duplication than this shows.

`--position` adds where `duplicated_tokens` stands among all files with copied code in the project, tests apart from other code; `--base <ref>` adds what it was before your change. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe files-by-duplicated-tokens --position --base main
```
