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

**Modes (`clones.mode`, default `strict`):** `strict` matches exact tokens, names and literal values included. `renamed` ignores name differences, so a copy with each variable renamed still groups — as long as every name maps one-to-one in first-occurrence order inside the span: `a + b` matches `x + y`, but not `x + x`. A projected run whose instances disagree on that mapping is split into one group per mapping, and a mapping left with one instance never groups. `loose` also ignores literal values, keeping their kind: `"hi"` matches `"bye"`, but a string never matches a number. Keywords, operators and structure always matter — different operators or tree shapes never group in any mode. Every instance's lines never move with the mode: `line_start` / `line_end` point at the same lines in every mode. The reported groups still differ by mode: `renamed` or `loose` can reveal a longer run that exact tokens could not see (so `token_length` can grow), and a split can drop an instance or let a shorter sub-run that `strict` pruned surface instead. Only the configured mode's groups are stored — switching modes replaces every group, including after a scoped run; the settings change makes incremental runs rebuild fully (re-tokenisation) and scoped runs re-detect over the cache. Renamed and loose also run the exact match, so every strict group is found (or lies inside a found group); shorter sub-runs of a projected run are not searched beyond exact candidates. Only the first 500 groups are stored (a higher `clones.minTokens` drops fewer) and groups with more than 100 instances are dropped as boilerplate.

```bash
codemap query --recipe clones
codemap query --recipe clones --params min_tokens=80
codemap query --recipe clones --params path_prefix=src/lib/
```

**`clones` vs `duplicates`:** `duplicates` compares one canonical hash per whole function body, so it catches structural twins but misses copy-paste inside larger functions, partial spans, and anything below function granularity. `clones` compares raw token runs anywhere in a file, so a block moved into a longer function still groups. `duplicates` needs no opt-in; `clones` costs a tokenisation pass plus a suffix-array build on every index run while enabled.

Empty when the detector is off — that is the default. Results cap at 50 groups per query (no truncation marker, and no group is cut mid-way).
