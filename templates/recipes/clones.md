---
anchor: global
category: Smells & quality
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
actions:
  - type: review-clone-span
    auto_fixable: false
    description: "Copy-pasted token run across files. Open each instance with snippet; extract a shared helper when the duplication is real rather than incidental."
---

Copy-pasted token spans grouped across files, so duplicated blocks surface even when they sit inside different larger functions.

Token-level clone groups from the opt-in detector (`clones: { enabled: true }` or `--with-clones`). Every instance is a run of at least `clones.minTokens` code tokens — identifiers, literals, operators, statement kinds — found by a suffix array over all indexed TS/JS files. Structure markers (`/` closes, `f:*` field markers, `hole`) are matched but do not count toward the length. Spans shorter than the threshold are never stored. TS/JS only today — CSS token streams are not collected yet.

```bash
codemap query --recipe clones
codemap query --recipe clones --params min_tokens=80
codemap query --recipe clones --params path_prefix=src/lib/
```

**`clones` vs `duplicates`:** `duplicates` compares one canonical hash per whole function body, so it catches structural twins but misses copy-paste inside larger functions, partial spans, and anything below function granularity. `clones` compares raw token runs anywhere in a file, so a block moved into a longer function still groups. `duplicates` needs no opt-in; `clones` costs a tokenisation pass plus a suffix-array build on every index run while enabled.

Empty when the detector is off, which is the default. Then a message says so, and a gate on this recipe fails. Results cap at 50 groups per query (no truncation marker, and no group is cut mid-way).
