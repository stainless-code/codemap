---
anchor: global
category: Smells & quality
params:
  - name: min_tokens
    type: number
    required: false
    default: 40
    description: Minimum copied length in code tokens (default 40; structure markers do not count). As a gate this is the window size; as a plain query it is the shortest span shown
actions:
  - type: review-clone-span
    auto_fixable: false
    description: "Newly copied blocks from an introduced gate. Open the copied span and the other copy it matches; extract a shared helper when the duplication is real rather than incidental."
---

Copied blocks: one row per copied span, with the place of another copy and its token count.
Columns are `file_path`, `line_start`, `line_end`, `another_file_path`, `another_line_start`, `another_line_end`, and `copied_tokens` (the span length in code tokens). Empty when clone detection is off, which is the default: turn it on with `clones: { enabled: true }` or `--with-clones`. TS/JS only today. At most 500 rows are returned.

```bash
codemap query --recipe new-copies
codemap query --recipe new-copies --params min_tokens=80
```

As a plain query this lists the detector's copied spans at head, one row per span — the `clones` recipe answers the same question with group ids. As a gate, use scope `introduced` with `codemap gate --base <ref>`: windows of `min_tokens` code tokens are counted at head and at the merge base, neighbouring new windows of one file that follow each other and whose other copy runs along are joined into one block row, and only blocks in changed files are reported. A window counts when it occurs at least twice at head and more often than at the merge base. Counting against the base is what lets a renamed file, a bug fix inside one copy, a shorter copy, and lines that only move pass, while a first, third, or longer copy fails — each as one block row, so a gate `max` counts blocks. A copy with a changed line in the middle gives two block rows, because the windows bridging the change are no longer copied. See the gate guide for the preset, its limits, and how to turn clone detection on without old copies counting as new.

**`new-copies` vs `clones` vs `clone-hotspots`:** as a gate `new-copies` counts newly copied blocks against a base; `clones` lists maximal repeated spans with group ids, and `clone-hotspots` ranks files by duplicated tokens. All three need clone detection on.
