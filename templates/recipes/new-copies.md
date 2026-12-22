---
anchor: global
category: Smells & quality
identity:
  - file_path
  - line_start
  - line_end
  - another_file_path
  - another_line_start
params:
  - name: min_tokens
    type: number
    required: false
    default: 40
    description: Window size in code tokens (default 40; every window of this many consecutive code tokens is a fingerprint, and structure markers do not count)
actions:
  - type: review-clone-span
    auto_fixable: false
    description: "Newly copied windows from an introduced gate. Open the copied span and the other copy it matches; extract a shared helper when the duplication is real rather than incidental."
---

Copied code windows: every window of `min_tokens` consecutive code tokens that occurs at least twice in the project, with the place of another copy.

One row per window occurrence: `file_path`, `line_start`, `line_end`, `another_file_path`, `another_line_start`. Windows landing on the same line range collapse to one row. Empty when clone detection is off, which is the default: turn it on with `clones: { enabled: true }` or `--with-clones`. TS/JS only today. At most 500 rows are returned.

```bash
codemap query --recipe new-copies
codemap query --recipe new-copies --params min_tokens=80
```

As a gate, this recipe counts only newly copied windows. Use it with scope `introduced` and `codemap gate --base <ref>`: a window counts when it occurs more often at head than at the merge base and at least twice at head, and only occurrences in changed files are reported. Counting against the base is what lets a renamed file, a bug fix inside one copy, a shorter copy, and lines that only move pass, while a first, third, or longer copy fails. See the gate guide for the preset, its limits, and how to turn clone detection on without old copies counting as new.

**`new-copies` vs `clones` vs `clone-hotspots`:** this recipe slides a fixed-size window over every file and reports each copied window; `clones` lists maximal repeated spans from the detector, and `clone-hotspots` ranks files by duplicated tokens. All three need clone detection on.
