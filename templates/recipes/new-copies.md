---
anchor: global
category: Smells & quality
identity:
  - file_path
  - another_file_path
  - block_hash
params:
  - name: min_tokens
    type: number
    required: false
    default: 40
    description: Minimum copied length in code tokens (default 40; structure markers are compared but do not count). As a gate this is the window size and the least added tokens a block needs. As a plain query it filters spans, but the detector only stores spans of at least clones.min_tokens (default 40), so lower values show no more
actions:
  - type: review-clone-span
    auto_fixable: false
    description: "Copied blocks at head, and newly copied blocks from an introduced gate. Open the copied span and the other copy it matches; extract a shared helper when the duplication is real rather than incidental."
---

Copied blocks: one row per copied span, with the place of another copy and its token count.
Columns are `file_path`, `line_start`, `line_end`, `another_file_path`, `another_line_start`, `another_line_end`, `copied_tokens` (the span length in code tokens), and `block_hash` (a content hash of the span, from the clone group on a plain query). Empty when clone detection is off, which is the default: turn it on with `clones: { enabled: true }` or `--with-clones`. TS/JS only today. At most 500 rows are returned.

```bash
codemap query --recipe new-copies
codemap query --recipe new-copies --params min_tokens=80
```

As a plain query this lists the detector's copied spans at head, one row per span — the `clones` recipe answers the same question with group ids. As a gate, use scope `introduced` with `codemap gate --base <ref>`: a finding is a block with at least `min_tokens` code tokens on lines this change added (rename-aware diff against the working tree) that also occurs elsewhere at head and more often than at the merge base. Windows of `min_tokens` code tokens, structure markers included, are counted at head and at the base; neighbouring new windows whose other copy runs along join into one block row along the longest-matching partner. So a rename or move, a bug fix inside one copy, the same small edit in both copies, a shorter or removed copy, and lines that only move pass, while a first, third, or longer copy fails — each as one block row, so a gate `max` counts blocks. A block that is new to the repository and appears twice in the change is one finding (the second occurrence is the copy); copies of an existing block count once per added occurrence. A copy with a changed line in the middle gives two block rows, because the windows bridging the change are no longer copied. See the gate guide for the preset, its limits, and how to turn clone detection on without old copies counting as new.

**`new-copies` vs `clones` vs `clone-hotspots`:** as a gate `new-copies` counts newly copied blocks against a base; `clones` lists maximal repeated spans with group ids, and `clone-hotspots` ranks files by duplicated tokens. All three need clone detection on.
