---
anchor: global
category: Code shape
identity:
  - file_path
  - token_length
group:
  column: group_id
  noun: group
params:
  - name: min_tokens
    type: number
    required: false
    default: 40
    description: Minimum repeated run length in code tokens (default 40; structure markers do not count, and the index never stores anything shorter than its configured clones.minTokens)
  - name: min_count
    type: number
    required: false
    default: 2
    description: Minimum in-scope instances per clone group (default 2)
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Optional file_path prefix filter; instance_count is recomputed for the in-scope rows only
  - name: include_tests
    type: boolean
    required: false
    default: false
    description: Include copies in test files (test suites, *.test.* / *.test-d.* / *.spec.* / *.e2e.*, and test, tests, __tests__ or __mocks__ folders)
  - name: include_imports
    type: boolean
    required: false
    default: false
    description: Include copies that are only a list of imports
  - name: group_limit
    type: number
    required: false
    default: 50
    no_limit: -1
    description: Maximum groups to return (default 50; -1 for all)
actions:
  - type: review-clone-span
    auto_fixable: false
    description: "The same run of tokens stands in every place of the group. Compare them."
---

Copy-pasted token spans grouped across files, so duplicated blocks surface even when they sit inside different larger functions.

Token-level clone groups from the opt-in detector (`clones: { enabled: true }` in the config, or `codemap --with-clones`). Every instance is a run of at least `clones.minTokens` code tokens — identifiers, literals, operators, statement kinds — found by a suffix array over all indexed TS/JS files. Structure markers (`/` closes, `f:*` field markers, `hole`) are matched but do not count toward the length. Spans shorter than the threshold are never stored. TS/JS only today — CSS token streams are not collected yet.

```bash
codemap query --recipe clones
codemap query --recipe clones --params min_tokens=80
codemap query --recipe clones --params path_prefix=src/lib/
codemap query --recipe clones --params include_tests=true
codemap query --recipe clones --params include_imports=true
```

**`clones` vs `duplicates`:** `duplicates` compares one canonical hash per whole function body, so it catches structural twins but misses copy-paste inside larger functions, partial spans, and anything below function granularity. `clones` compares raw token runs anywhere in a file, so a block moved into a longer function still groups. `duplicates` needs no opt-in; `clones` costs a tokenisation pass plus a suffix-array build on every index run while enabled.

Empty when the detector is off, which is the default. Then a message says so, and a gate on this recipe fails. Results cap at `group_limit` groups (default 50), longest first, and no group is cut mid-way. If groups are cut, a message names the total. A gate, `--summary` and `--group-by` count groups, not places. Tests are left out unless `include_tests=true`.

**Imports are no copies.** Files that use the same modules have the same `import`, `export … from` and `require` lines at the top, and nobody can put those into one place. A copy never runs into such a list, so the lines around it have to be long enough on their own. The one exception: files that are the same apart from their imports are a copy as long as they reach `clones.minTokens` with the imports, and `token_length` has the imports too. Lists that are equal are left out, also in a gate, and a message says how many. `include_imports=true` shows them.

The index stores every group, except runs repeated more than 100 times, which are boilerplate.
